// Copyright (c) 2026 discorgento (https://discorgento.com/)
// SPDX-License-Identifier: MIT

// Ported from discorgento/ouija (site/src/lib/dust.ts).

export interface ParticleCloudConfig {
  maxCells: number;
  pad: number;
  repelRadius: number;
  forceScale: number;
  /** Dot radius relative to the grid gap; above 0.5 neighbours overlap. */
  dotRadius?: number;
}

/**
 * High-performance Structure-of-Arrays (SoA) particle engine backed by
 * TypedArrays and an offscreen color-quantized circular sprite atlas.
 * Physics are dt-normalized so 240 / 120 / 60 fps tiers behave identically.
 */
export class ParticleCloud {
  count = 0;
  private hx = new Float32Array(0);
  private hy = new Float32Array(0);
  private px = new Float32Array(0);
  private py = new Float32Array(0);
  private vx = new Float32Array(0);
  private vy = new Float32Array(0);
  private spin = new Int8Array(0);
  private randK = new Float32Array(0);
  private colorIdx = new Uint8Array(0);

  private atlas: HTMLCanvasElement | null = null;
  private cellPx = 0;
  private baseLogicalSize = 3;
  private pRadius = 1.5;

  private pad = 0;
  private cw = 0;
  private ch = 0;
  private repelRadius = 80;
  private forceScale = 1;

  /**
   * Samples non-transparent pixels from an offscreen source canvas and builds
   * a quantized circular sprite atlas for fast GPU-accelerated blitting.
   */
  buildFromCanvas(
    src: HTMLCanvasElement,
    lw: number,
    lh: number,
    dpr: number,
    config: ParticleCloudConfig,
  ): boolean {
    const sctx = src.getContext('2d', { willReadFrequently: true });
    if (!sctx || lw <= 0 || lh <= 0) return false;

    this.pad = config.pad;
    this.cw = lw + config.pad * 2;
    this.ch = lh + config.pad * 2;
    this.repelRadius = config.repelRadius;
    this.forceScale = config.forceScale;

    const imgData = sctx.getImageData(0, 0, lw, lh).data;
    const gap = Math.max(2, Math.round(lw / config.maxCells));
    this.pRadius = gap * (config.dotRadius ?? 0.62);

    // First pass: count active particles and collect quantized palette
    const tempIndices: number[] = [];
    const paletteMap = new Map<number, number>();
    const paletteRgb: number[] = [];

    const quantizeShift = 3; // 5-bit per channel (32 levels), falls back to 4-bit with nearest-match cap
    const findNearestColor = (r: number, g: number, b: number): number => {
      let bestIdx = 0;
      let bestDist = Infinity;
      const count = paletteRgb.length / 3;
      for (let i = 0; i < count; i++) {
        const dr = (paletteRgb[i * 3] as number) - r;
        const dg = (paletteRgb[i * 3 + 1] as number) - g;
        const db = (paletteRgb[i * 3 + 2] as number) - b;
        const dist = dr * dr + dg * dg + db * db;
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      return bestIdx;
    };

    const collect = (shift: number, mapExcess: boolean): boolean => {
      tempIndices.length = 0;
      paletteMap.clear();
      paletteRgb.length = 0;

      for (let y = gap * 0.5; y < lh; y += gap) {
        const iy = Math.floor(y);
        for (let x = gap * 0.5; x < lw; x += gap) {
          const ix = Math.floor(x);
          const off = (iy * lw + ix) * 4;
          if ((imgData[off + 3] as number) < 110) continue;

          const r = imgData[off] as number;
          const g = imgData[off + 1] as number;
          const b = imgData[off + 2] as number;
          const qr = r >> shift;
          const qg = g >> shift;
          const qb = b >> shift;
          const key = (qr << 16) | (qg << 8) | qb;

          let cIdx = paletteMap.get(key);
          if (cIdx === undefined) {
            if (paletteRgb.length >= 64 * 3) {
              if (!mapExcess) return false;
              cIdx = findNearestColor(r, g, b);
            } else {
              cIdx = paletteRgb.length / 3;
              paletteMap.set(key, cIdx);
              paletteRgb.push(r, g, b);
            }
          }

          tempIndices.push(x + this.pad, y + this.pad, cIdx);
        }
      }
      return true;
    };

    if (!collect(quantizeShift, false)) {
      collect(4, true);
    }

    const n = tempIndices.length / 3;
    this.count = n;
    if (n === 0) {
      this.atlas = null;
      return true;
    }

    if (this.hx.length < n) {
      this.hx = new Float32Array(n);
      this.hy = new Float32Array(n);
      this.px = new Float32Array(n);
      this.py = new Float32Array(n);
      this.vx = new Float32Array(n);
      this.vy = new Float32Array(n);
      this.spin = new Int8Array(n);
      this.randK = new Float32Array(n);
      this.colorIdx = new Uint8Array(n);
    }

    for (let i = 0; i < n; i++) {
      const base = i * 3;
      const x = tempIndices[base] as number;
      const y = tempIndices[base + 1] as number;
      this.hx[i] = x;
      this.hy[i] = y;
      this.px[i] = x;
      this.py[i] = y;
      this.vx[i] = 0;
      this.vy[i] = 0;
      this.spin[i] = Math.random() < 0.5 ? -1 : 1;
      this.randK[i] = 0.6 + Math.random() * 0.8;
      this.colorIdx[i] = tempIndices[base + 2] as number;
    }

    this.buildAtlas(paletteRgb, dpr);
    return true;
  }

  private buildAtlas(paletteRgb: number[], dpr: number): void {
    const colorCount = paletteRgb.length / 3;
    if (colorCount === 0) {
      this.atlas = null;
      return;
    }

    const radiusPx = this.pRadius * dpr;
    const cellPx = Math.max(8, Math.ceil(radiusPx * 2) + 4);
    this.cellPx = cellPx;
    this.baseLogicalSize = cellPx / dpr;

    const atlas = this.atlas ?? document.createElement('canvas');
    atlas.width = cellPx * colorCount;
    atlas.height = cellPx;
    const actx = atlas.getContext('2d');
    if (!actx) return;

    actx.clearRect(0, 0, atlas.width, atlas.height);
    const half = cellPx * 0.5;

    for (let i = 0; i < colorCount; i++) {
      const r = paletteRgb[i * 3] as number;
      const g = paletteRgb[i * 3 + 1] as number;
      const b = paletteRgb[i * 3 + 2] as number;
      const cx = i * cellPx + half;
      actx.fillStyle = `rgb(${r},${g},${b})`;
      actx.beginPath();
      actx.arc(cx, half, radiusPx, 0, 6.2831853);
      actx.fill();
    }

    this.atlas = atlas;
  }

  resetToHome(): void {
    const n = this.count;
    for (let i = 0; i < n; i++) {
      this.px[i] = this.hx[i] as number;
      this.py[i] = this.hy[i] as number;
      this.vx[i] = 0;
      this.vy[i] = 0;
    }
  }

  burst(mx: number, my: number): void {
    const n = this.count;
    const R = this.repelRadius;
    const FS = this.forceScale;
    for (let i = 0; i < n; i++) {
      const dx = (this.px[i] as number) - mx;
      const dy = (this.py[i] as number) - my;
      const dd = Math.sqrt(dx * dx + dy * dy) || 1;
      if (dd < R) {
        const f = (1 - dd / R) * 18 * (this.randK[i] as number) * FS;
        (this.vx[i] as number) += (dx / dd) * f;
        (this.vy[i] as number) += (dy / dd) * f;
      }
    }
  }

  /**
   * Advances particle physics by dtSec. Returns average kinetic energy/displacement
   * so callers know when particles have settled back to rest.
   */
  step(
    dtSec: number,
    over: boolean,
    mx: number,
    my: number,
    mvx: number,
    mvy: number,
  ): number {
    const n = this.count;
    if (n === 0) return 0;

    const dt60 = dtSec * 60;
    const damp = 0.93 ** dt60;
    const spring = 0.02 * dt60;
    const noiseScale = Math.sqrt(dt60);
    const R = this.repelRadius;
    const R2 = R * R;
    const FS = this.forceScale;
    const cw = this.cw;
    const ch = this.ch;
    const wallMargin = Math.min(34, this.pad * 0.55);

    let energySum = 0;

    for (let i = 0; i < n; i++) {
      let x = this.px[i] as number;
      let y = this.py[i] as number;
      let vx = this.vx[i] as number;
      let vy = this.vy[i] as number;
      const hx = this.hx[i] as number;
      const hy = this.hy[i] as number;

      if ([x, y, vx, vy].some(Number.isNaN)) {
        x = hx;
        y = hy;
        vx = 0;
        vy = 0;
      }

      if (over) {
        const dx = x - mx;
        const dy = y - my;
        const d2 = dx * dx + dy * dy;
        if (d2 < R2 && d2 > 0.01) {
          const dd = Math.sqrt(d2);
          const t = 1 - dd / R;
          const f = t * Math.sqrt(t) * 9.5 * (this.randK[i] as number) * FS;
          const s = this.spin[i] as number;
          const nx = dx / dd;
          const ny = dy / dd;
          vx +=
            (nx * f - ny * f * 0.45 * s + mvx * t * 0.36) * dt60 +
            (Math.random() - 0.5) * f * 1.9 * noiseScale;
          vy +=
            (ny * f + nx * f * 0.45 * s + mvy * t * 0.36) * dt60 +
            (Math.random() - 0.5) * f * 1.9 * noiseScale;
        }
      }

      vx += (hx - x) * spring;
      vy += (hy - y) * spring;

      // Soft cushion near canvas edges so particles never slam into a hard box
      if (wallMargin > 0) {
        if (x < wallMargin) vx += (wallMargin - x) * 0.045 * dt60;
        else if (x > cw - wallMargin)
          vx -= (x - (cw - wallMargin)) * 0.045 * dt60;
        if (y < wallMargin) vy += (wallMargin - y) * 0.045 * dt60;
        else if (y > ch - wallMargin)
          vy -= (y - (ch - wallMargin)) * 0.045 * dt60;
      }

      vx *= damp;
      vy *= damp;
      x += vx * dt60;
      y += vy * dt60;

      this.px[i] = x;
      this.py[i] = y;
      this.vx[i] = vx;
      this.vy[i] = vy;

      const dispX = hx - x;
      const dispY = hy - y;
      energySum +=
        Math.abs(vx) + Math.abs(vy) + Math.sqrt(dispX * dispX + dispY * dispY);
    }

    return energySum / n;
  }

  /**
   * Renders particles using pre-rasterized circular sprites from the offscreen atlas.
   */
  render(ctx: CanvasRenderingContext2D, opacity = 1): void {
    const n = this.count;
    const atlas = this.atlas;
    if (n === 0 || !atlas || opacity <= 0.01) return;

    const cellPx = this.cellPx;
    const baseSize = this.baseLogicalSize;
    const cw = this.cw;
    const ch = this.ch;
    const edgeFade = Math.min(34, this.pad * 0.55);
    let lastAlpha = -1;

    for (let i = 0; i < n; i++) {
      const x = this.px[i] as number;
      const y = this.py[i] as number;
      const edgeDist = Math.min(x, cw - x, y, ch - y);
      if (edgeDist <= 0.5) continue;

      const dx = (this.hx[i] as number) - x;
      const dy = (this.hy[i] as number) - y;
      const disp = Math.sqrt(dx * dx + dy * dy);

      let rawAlpha = Math.max(0.3, 1 - disp / 220) * opacity;
      if (edgeFade > 0 && edgeDist < edgeFade) {
        const ef = edgeDist / edgeFade;
        rawAlpha *= ef * ef;
      }
      const qAlpha = Math.round(rawAlpha * 20) * 0.05;
      if (qAlpha <= 0) continue;
      if (qAlpha !== lastAlpha) {
        ctx.globalAlpha = qAlpha;
        lastAlpha = qAlpha;
      }

      const scale = 1 - Math.min(disp / 260, 0.4);
      const drawSize = baseSize * scale;
      const half = drawSize * 0.5;
      const sx = (this.colorIdx[i] as number) * cellPx;

      ctx.drawImage(
        atlas,
        sx,
        0,
        cellPx,
        cellPx,
        x - half,
        y - half,
        drawSize,
        drawSize,
      );
    }

    ctx.globalAlpha = 1;
  }
}
