// tTerrain from the heights, one texel per sample: height, normal x and z (central differences),
// and cavity (mean of the samples 3 away minus the centre). Same sums as terrainTextureCpu.
precision highp float;
precision highp int;
uniform highp sampler2D tH;
uniform float uStep, uCav;
out vec4 outT;

float h(ivec2 p) { return texelFetch(tH, p, 0).r; }

void main() {
  ivec2 last = textureSize(tH, 0) - 1, p = ivec2(gl_FragCoord.xy);
  ivec2 p0 = max(p - 1, ivec2(0)), p1 = min(p + 1, last);
  float gx = (h(ivec2(p1.x, p.y)) - h(ivec2(p0.x, p.y))) / (float(p1.x - p0.x) * uStep);
  float gz = (h(ivec2(p.x, p1.y)) - h(ivec2(p.x, p0.y))) / (float(p1.y - p0.y) * uStep);
  float inv = inversesqrt(gx * gx + 1.0 + gz * gz);
  float s = 0.0, n = 0.0;
  for (int dr = -3; dr <= 3; dr += 3) for (int dc = -3; dc <= 3; dc += 3) {
    ivec2 q = p + ivec2(dc, dr);
    if ((dr != 0 || dc != 0) && all(greaterThanEqual(q, ivec2(0))) && all(lessThanEqual(q, last))) { s += h(q); n += 1.0; }
  }
  float c = h(p);
  outT = vec4(c, -gx * inv, -gz * inv, clamp((s / n - c) / uCav, -1.0, 1.0));
}
