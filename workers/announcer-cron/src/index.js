// The Substack → Discord announcer, run entirely on Cloudflare.
//
// Why it lives here and not in GitHub Actions: GitHub's `schedule` dispatcher
// has no SLA (delays are documented, queued runs can be dropped) and in this
// org it was measured 6–10 hours behind the nominal minute, with zero runs for
// a fresh workflow. Driving it from a cron Worker needed a PAT, which needed a
// secret, which needed a repo the PAT could see — three chances to fail before
// the first announcement. Here there is no credential at all: the Worker reads
// the public feed and posts through the Discord webhook, which is already a
// repo secret that CI syncs in.
//
// State (the last announced post, plus the feed's health) lives in a Durable
// Object: it survives redeploys, needs no namespace to be created by hand, and
// is what keeps a post from being announced twice.
//
// The one failure mode that used to be silent: the feed answering 4xx/5xx for
// days. The tick "succeeded" with nothing to announce, so nobody found out
// until the next edition never appeared. After ALERT_AFTER_FAILURES consecutive
// misses (~6 h) the Worker says so in the channel, once per outage, and resets
// the counter as soon as the feed answers again.
//
// The failure mode that made that alert useless: Substack throttling this
// Worker's scheduled-egress with 429 while the feed stayed up. A rate limit is
// not an outage — it is one tick that did not get through, retried ten minutes
// later — so it is logged and never counted, and cannot page anyone.

import { DurableObject } from 'cloudflare:workers';
import { discordAlert, discordMessage, selectNewPosts } from './announce.js';
import { readFeed } from './feed.js';

const STATE_NAME = 'substack';
const WEBHOOK_ATTEMPTS = 3;
// 36 ticks × 10 min ≈ 6 h. One hour was short enough that a routine throttle
// turned into a page; six hours is long enough that only a feed that is really
// down reaches the channel.
const ALERT_AFTER_FAILURES = 36;
// Minimum gap between two passes started through POST /run.
const RUN_COOLDOWN_MS = 30_000;
// How long one pass may hold the lease. A pass is bounded (feed retries, the
// archive read and three webhook attempts stay well under two minutes), so five
// is generous, and still shorter than the cron period: a pass that died without
// releasing cannot block the next tick.
const PASS_LEASE_MS = 5 * 60_000;

export class AnnouncerState extends DurableObject {
  /**
   * Take the right to run an announcing pass. The decision runs inside the
   * object, where storage calls are serialized, so two passes that start at the
   * same time (a cron tick and a `POST /run`, or two `POST /run`) cannot both
   * read "nothing announced yet" and post the same edition twice with an
   * `@everyone`. The lease expires on its own, so a crashed pass never blocks
   * the next tick.
   * @param {number} [now]
   * @returns {Promise<boolean>} whether this caller now owns the pass.
   */
  async claim(now = Date.now()) {
    const lease = await this.ctx.storage.get('lease');
    if (typeof lease === 'number' && now - lease < PASS_LEASE_MS) return false;
    await this.ctx.storage.put('lease', now);
    return true;
  }

  /** Give the pass back, so the next one need not wait for the lease to expire. */
  async release() {
    await this.ctx.storage.delete('lease');
  }

  /** @returns {Promise<{announced: string, announcedAt: string} | null>} */
  async read() {
    return (await this.ctx.storage.get('announced')) ?? null;
  }

  /** @param {{announced: string, announcedAt: string}} state */
  async write(state) {
    await this.ctx.storage.put('announced', state);
  }

  /** @returns {Promise<{failures: number, alertedAt: string | null}>} */
  async health() {
    return (
      (await this.ctx.storage.get('health')) ?? { failures: 0, alertedAt: null }
    );
  }

  /** @param {{failures: number, alertedAt: string | null}} health */
  async setHealth(health) {
    await this.ctx.storage.put('health', health);
  }

  /**
   * What the last pass did and who started it. Without this a cron tick that
   * never got through is invisible: the status endpoint reads the feed from
   * its own request, which Substack may treat differently from the tick's.
   * @returns {Promise<Tick | null>}
   */
  async tick() {
    return (await this.ctx.storage.get('tick')) ?? null;
  }

  /** @param {Tick} tick */
  async setTick(tick) {
    await this.ctx.storage.put('tick', tick);
  }
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * POST a payload to the channel. Same policy as the rest of the repo: a 4xx
 * other than 429 is final, everything else backs off and retries.
 * @param {string} webhook
 * @param {object} payload
 */
async function postToDiscord(webhook, payload) {
  const body = JSON.stringify(payload);

  for (let attempt = 1; attempt <= WEBHOOK_ATTEMPTS; attempt++) {
    try {
      const response = await fetch(webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return true;
      if (response.status < 500 && response.status !== 429) {
        throw new Error(
          `webhook refused with ${response.status}: ${await response.text()}`,
        );
      }
      console.warn(
        `[announcer] webhook returned ${response.status}, attempt ${attempt}/${WEBHOOK_ATTEMPTS}`,
      );
    } catch (error) {
      // A refusal is not worth retrying; a network error is.
      if (
        error instanceof Error &&
        error.message.startsWith('webhook refused')
      ) {
        throw error;
      }
      console.warn(
        `[announcer] webhook failed on attempt ${attempt}/${WEBHOOK_ATTEMPTS}:`,
        error instanceof Error ? error.message : error,
      );
    }
    if (attempt < WEBHOOK_ATTEMPTS) await sleep(1000 * attempt);
  }

  return false;
}

/**
 * Count a feed miss and, past the threshold, say it in the channel — once per
 * outage. `alertedAt` is written only after Discord accepts the alert, so a
 * failed alert is retried on the next tick instead of being swallowed.
 * @param {Env} env
 * @param {AnnouncerState} state
 */
async function reportFeedFailure(env, state) {
  const health = await state.health();
  const failures = health.failures + 1;
  await state.setHealth({ failures, alertedAt: health.alertedAt });

  const shouldAlert = failures >= ALERT_AFTER_FAILURES && !health.alertedAt;
  if (!shouldAlert) {
    console.warn(`[announcer] feed miss ${failures}/${ALERT_AFTER_FAILURES}`);
    return;
  }

  if (!(await postToDiscord(env.DISCORD_WEBHOOK_URL, discordAlert(failures)))) {
    console.warn('[announcer] the outage alert could not be posted, retrying');
    return;
  }

  await state.setHealth({ failures, alertedAt: new Date().toISOString() });
  console.warn(`[announcer] outage alert posted after ${failures} misses`);
}

/**
 * One announcing pass. Throws only when something is genuinely wrong (no
 * webhook configured, or Discord refused) so the cron invocation shows up as
 * failed in the Worker's logs instead of going quiet.
 * @param {Env} env
 */
async function announce(env) {
  if (!env.DISCORD_WEBHOOK_URL) {
    throw new Error('DISCORD_WEBHOOK_URL is not set on the Worker');
  }

  const state = env.STATE.get(env.STATE.idFromName(STATE_NAME));
  const feed = await readFeed();

  // Throttled by Substack: the feed is up, this tick just was not allowed to
  // read it. Log it, count nothing, and let the next tick try again — paging
  // the channel here is exactly the noise this used to produce.
  if (!feed.ok) {
    if (feed.reason === 'rate-limited') {
      console.warn('[announcer] feed throttled, next tick retries');
      return { result: 'rate-limited', source: null, announced: [] };
    }
    // Unreachable: count it, maybe alert, and let the next tick retry.
    await reportFeedFailure(env, state);
    return { result: 'unavailable', source: null, announced: [] };
  }

  // Reachable but carrying nothing announceable: the same treatment as a miss.
  if (!feed.posts.length) {
    await reportFeedFailure(env, state);
    return { result: 'empty', source: feed.source, announced: [] };
  }

  // The feed answered: clear the outage, so a later one can alert again.
  await state.setHealth({ failures: 0, alertedAt: null });

  const fresh = selectNewPosts(feed.posts, await state.read());
  if (!fresh.length) {
    return { result: 'nothing-new', source: feed.source, announced: [] };
  }

  /** @type {string[]} */
  const announced = [];
  for (const post of fresh) {
    if (!(await postToDiscord(env.DISCORD_WEBHOOK_URL, discordMessage(post)))) {
      throw new Error(`giving up on ${post.url}`);
    }
    // Written after every successful post, so a mid-list failure resumes
    // instead of replaying.
    await state.write({
      announced: post.url,
      announcedAt: new Date().toISOString(),
    });
    announced.push(post.url);
    console.log(`[announcer] announced: ${post.title}`);
  }
  return { result: 'announced', source: feed.source, announced };
}

/**
 * One announcing pass plus its record: what happened is stored, so the status
 * endpoint can tell a tick that was throttled from one that never ran. A
 * failure is recorded too and then rethrown, so the invocation still shows up
 * as failed in the logs.
 * @param {Env} env
 * @param {'cron' | 'manual'} trigger
 * @returns {Promise<Outcome & {trigger: string, at: string}>}
 */
async function runPass(env, trigger) {
  const state = env.STATE.get(env.STATE.idFromName(STATE_NAME));
  const at = new Date().toISOString();

  // Another pass is running: leave it alone. Not recorded as a tick, so the
  // status endpoint keeps showing what the running pass last did.
  if (!(await state.claim())) {
    console.warn(`[announcer] a pass is already running, ${trigger} skipped`);
    return { trigger, at, result: 'busy', source: null, announced: [] };
  }

  try {
    const outcome = await announce(env);
    await state.setTick({ at, trigger, ...outcome });
    return { trigger, at, ...outcome };
  } catch (error) {
    await state.setTick({
      at,
      trigger,
      result: 'error',
      source: null,
      announced: [],
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  } finally {
    await state.release();
  }
}

export default {
  /**
   * Cron entry point. Awaited (not handed to waitUntil) so a failure surfaces
   * as a failed invocation.
   * @param {ScheduledController} _controller
   * @param {Env} env
   */
  async scheduled(_controller, env) {
    await runPass(env, 'cron');
  },

  /**
   * Read-only status: what was announced last, what the feed holds now, how the
   * feed has been behaving and which build is running (so a forgotten
   * `wrangler deploy` is visible). `feedStatus` tells a throttle (`rate-limited`)
   * apart from a real outage (`unavailable`) — the cron never alerts on the
   * former, so this is where a long one is visible. It never announces, so it
   * needs no token to be safe to call.
   * @param {Request} _request
   * @param {Env} env
   */
  async fetch(request, env) {
    const state = env.STATE.get(env.STATE.idFromName(STATE_NAME));

    // One announcing pass on demand: the same code the cron runs, so a fix can
    // be tested in seconds instead of waiting for the next tick. Idempotent
    // (the state decides what is new) and rate-limited to one pass per
    // RUN_COOLDOWN_MS so it cannot be used to hammer the feed.
    if (request.method === 'POST' && new URL(request.url).pathname === '/run') {
      // Optional: with RUN_TOKEN set (`wrangler secret put RUN_TOKEN`), the
      // caller must send `Authorization: Bearer <token>`. Left unset, the
      // endpoint behaves as before, so deploying this changes nothing until a
      // token is configured.
      if (
        env.RUN_TOKEN &&
        request.headers.get('authorization') !== `Bearer ${env.RUN_TOKEN}`
      ) {
        return Response.json({ result: 'unauthorized' }, { status: 401 });
      }
      const last = await state.tick();
      if (last && Date.now() - Date.parse(last.at) < RUN_COOLDOWN_MS) {
        return Response.json(
          { result: 'cooldown', lastTick: last },
          { status: 429 },
        );
      }
      try {
        const outcome = await runPass(env, 'manual');
        return Response.json(outcome, {
          status: outcome.result === 'busy' ? 409 : 200,
        });
      } catch (error) {
        return Response.json(
          {
            result: 'error',
            error: error instanceof Error ? error.message : String(error),
          },
          { status: 500 },
        );
      }
    }

    const [announced, health, feed, lastTick] = await Promise.all([
      state.read(),
      state.health(),
      // A snapshot: one attempt, so the backoff a real tick needs cannot turn
      // this endpoint into a 60-second call.
      readFeed({ attempts: 1 }),
      state.tick(),
    ]);
    return Response.json({
      lastAnnounced: announced?.announced ?? null,
      lastAnnouncedAt: announced?.announcedAt ?? null,
      feedStatus: feed.ok ? 'ok' : feed.reason,
      feedSource: feed.ok ? feed.source : null,
      feedPosts: feed.ok ? feed.posts.length : null,
      newest: feed.ok ? (feed.posts[0]?.url ?? null) : null,
      feedFailures: health.failures,
      outageAlertedAt: health.alertedAt,
      lastTick,
      version: env.CF_VERSION_METADATA ?? null,
    });
  },
};

/**
 * @typedef {object} Outcome
 * @property {'announced' | 'nothing-new' | 'rate-limited' | 'unavailable' | 'empty' | 'busy'} result
 * @property {'rss' | 'archive' | null} source Which read answered.
 * @property {string[]} announced URLs posted in this pass.
 */

/**
 * @typedef {object} Tick
 * @property {string} at ISO time the pass started.
 * @property {string} trigger `cron` or `manual`.
 * @property {string} result An Outcome result, or `error`.
 * @property {'rss' | 'archive' | null} source
 * @property {string[]} announced
 * @property {string} [error]
 */

/**
 * @typedef {object} Env
 * @property {string} DISCORD_WEBHOOK_URL Discord channel webhook (secret).
 * @property {string} [RUN_TOKEN] When set, POST /run requires it as a bearer token.
 * @property {DurableObjectNamespace} STATE Announcement state.
 * @property {{id: string, tag: string, timestamp: string}} [CF_VERSION_METADATA]
 *   Set by the `version_metadata` binding: which build is deployed.
 */
