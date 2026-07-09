#version 450

// Warzone 2100 - final present pass (world_to_screen).
// Post stack (all injected over the stock blit-to-screen pass):
//   [CAS sharpen] -> sRGB->linear -> [bloom] -> *exposure -> tonemap
//   -> [color grade] -> [vignette] -> [dither] -> out
//
// Verified from WZ Vulkan source (gfx_api_vk.cpp): swapchain + scene buffer are
// *_UNORM (colorSpace SRGB_NONLINEAR) => no hardware sRGB encode/decode; the
// sampled scene colour is already sRGB-display, and our output must be too.
//
// Compile-time switches (glslangValidator -D...):
//   TONEMAP_ACES | TONEMAP_AGX          EXPOSURE=<f> (1.0)
//   BLOOM   BLOOM_INTENSITY(0.5) BLOOM_THRESHOLD(0.75) BLOOM_RADIUS(32)
//   GODRAYS SUN_X(0.5) SUN_Y(0.12) GODRAY_SAMPLES(32) GODRAY_DENSITY(0.9)
//           GODRAY_WEIGHT(0.4) GODRAY_DECAY(0.96) GODRAY_THRESHOLD(0.55)
//           GODRAY_INTENSITY(0.6)
//   SHARPEN SHARPEN_AMOUNT(0.5)
//   GRADE   SATURATION(1.0) CONTRAST(1.0) WB_R/WB_G/WB_B(1.0)
//   VIGNETTE VIGNETTE_STRENGTH(0.28) VIGNETTE_START(0.55)
//   DITHER

layout(std140, set = 0, binding = 0) uniform cbuffer {
	float gamma;   // engine-provided; layout MUST NOT change
};

layout(set = 1, binding = 0) uniform sampler2D Texture;

layout(location = 0) in vec2 texCoords;
layout(location = 0) out vec4 FragColor;

#ifndef EXPOSURE
#define EXPOSURE 1.0
#endif

vec3 srgbToLinear(vec3 c) {
	return mix(c / 12.92, pow((c + 0.055) / 1.055, vec3(2.4)), step(vec3(0.04045), c));
}
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

// ---- Tonemappers (linear in -> sRGB display out) ----
vec3 tonemapACES(vec3 x) {
	const float a = 2.51, b = 0.03, c = 2.43, d = 0.59, e = 0.14;
	return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}
vec3 agxContrast(vec3 x) {
	vec3 x2 = x * x;
	vec3 x4 = x2 * x2;
	return + 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4
	       - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
vec3 tonemapAgX(vec3 val) {
	const mat3 agx_mat = mat3(
		0.842479062253094, 0.0423282422610123, 0.0423756549057051,
		0.0784335999999992, 0.878468636469772, 0.0784336,
		0.0792237451477643, 0.0791661274605434, 0.879142973793104);
	const mat3 agx_mat_inv = mat3(
		 1.19687900512017,  -0.0528968517574562, -0.0529716355144438,
		-0.0980208811401368, 1.15190312990417,   -0.0980434501171241,
		-0.0990297440797205,-0.0989611768448433,   1.15107367264116);
	const float min_ev = -12.47393, max_ev = 4.026069;
	val = agx_mat * val;
	val = clamp(log2(val), min_ev, max_ev);
	val = (val - min_ev) / (max_ev - min_ev);
	val = agxContrast(val);
	val = agx_mat_inv * val;
	return clamp(val, 0.0, 1.0);
}

// ---- CAS: contrast-adaptive sharpening (AMD FidelityFX, sharpen-only) ----
#if defined(SHARPEN)
#ifndef SHARPEN_AMOUNT
#define SHARPEN_AMOUNT 0.5
#endif
vec3 casSharpen(vec2 uv, vec2 texel) {
	vec3 a = texture(Texture, uv + texel * vec2(-1.0,-1.0)).rgb;
	vec3 b = texture(Texture, uv + texel * vec2( 0.0,-1.0)).rgb;
	vec3 c = texture(Texture, uv + texel * vec2( 1.0,-1.0)).rgb;
	vec3 d = texture(Texture, uv + texel * vec2(-1.0, 0.0)).rgb;
	vec3 e = texture(Texture, uv).rgb;
	vec3 f = texture(Texture, uv + texel * vec2( 1.0, 0.0)).rgb;
	vec3 g = texture(Texture, uv + texel * vec2(-1.0, 1.0)).rgb;
	vec3 h = texture(Texture, uv + texel * vec2( 0.0, 1.0)).rgb;
	vec3 i = texture(Texture, uv + texel * vec2( 1.0, 1.0)).rgb;

	vec3 mnRGB = min(min(min(d, e), min(f, b)), h);
	mnRGB += min(mnRGB, min(min(a, c), min(g, i)));
	vec3 mxRGB = max(max(max(d, e), max(f, b)), h);
	mxRGB += max(mxRGB, max(max(a, c), max(g, i)));

	vec3 rcpM = 1.0 / max(mxRGB, vec3(1e-4));
	vec3 amp = clamp(min(mnRGB, 2.0 - mxRGB) * rcpM, 0.0, 1.0);
	amp = sqrt(amp);
	float peak = -1.0 / mix(8.0, 5.0, clamp(float(SHARPEN_AMOUNT), 0.0, 1.0));
	vec3 w = amp * peak;
	vec3 rcpW = 1.0 / (1.0 + 4.0 * w);
	return clamp((b * w + d * w + f * w + h * w + e) * rcpW, 0.0, 1.0);
}
#endif

// ---- Multi-scale approximate bloom (single pass) ----
// Real bloom is a downsampled mip-chain of Gaussians. Without extra render
// targets we approximate it by summing several jittered golden-angle disks at
// increasing radii: a tight bright core plus progressively wider, softer halos.
// A quadratic soft-knee bright pass removes the harsh onset of a hard threshold,
// and a per-pixel spiral rotation turns the single-disk ringing/grain into fine
// noise that the final dither pass masks -> smooth, wide, cinematic glow.
#if defined(BLOOM)
#ifndef BLOOM_INTENSITY
#define BLOOM_INTENSITY 0.5
#endif
#ifndef BLOOM_THRESHOLD
#define BLOOM_THRESHOLD 0.75
#endif
#ifndef BLOOM_RADIUS
#define BLOOM_RADIUS 32.0
#endif
#ifndef BLOOM_KNEE          // soft-knee width as a fraction of the threshold
#define BLOOM_KNEE 0.6
#endif
vec3 brightPass(vec3 lin) {
	float l = luma(lin);
	float thr = float(BLOOM_THRESHOLD);
	float knee = thr * float(BLOOM_KNEE) + 1e-4;
	// quadratic soft knee (Unity/Jimenez): smooth ramp across [thr-knee, thr+knee]
	float soft = clamp(l - thr + knee, 0.0, 2.0 * knee);
	soft = soft * soft / (4.0 * knee);
	float contrib = max(soft, l - thr) / max(l, 1e-4);
	return lin * max(contrib, 0.0);
}
float bloomHash(vec2 p) {                 // cheap per-pixel hash for spiral jitter
	vec3 p3 = fract(vec3(p.xyx) * 0.1031);
	p3 += dot(p3, p3.yzx + 33.33);
	return fract((p3.x + p3.y) * p3.z);
}
// one jittered golden-angle disk, gaussian-weighted toward the centre
vec3 bloomDisk(vec2 uv, vec2 texel, float radius, int samples, float jitter) {
	const float GOLDEN = 2.39996323;
	vec3 sum = vec3(0.0);
	float wsum = 0.0;
	for (int i = 0; i < samples; i++) {
		float t = (float(i) + 0.5) / float(samples);
		float r = sqrt(t) * radius;
		float ang = float(i) * GOLDEN + jitter;
		vec2 off = vec2(cos(ang), sin(ang)) * r * texel;
		vec3 s = srgbToLinear(texture(Texture, uv + off).rgb);
		float w = exp(-2.5 * t * t);
		sum += brightPass(s) * w;
		wsum += w;
	}
	return sum / max(wsum, 1e-4);
}
vec3 computeBloom(vec2 uv, vec2 texel) {
	float jitter = bloomHash(gl_FragCoord.xy) * 6.2831853;
	float R = float(BLOOM_RADIUS);
	// three octaves approximate a Gaussian mip-chain: tight core + wide soft halo.
	// Each octave is offset in jitter phase so their sampling patterns decorrelate.
	vec3 b  = bloomDisk(uv, texel, R,       28, jitter)       * 1.00;
	b      += bloomDisk(uv, texel, R * 2.5, 24, jitter + 1.7) * 0.65;
	b      += bloomDisk(uv, texel, R * 6.0, 20, jitter + 3.3) * 0.40;
	return b / (1.00 + 0.65 + 0.40);
}
#endif

// ---- God rays (post-process light scattering, GPU Gems 3 radial approach) ----
// No sun-position uniform is available in the present pass, so the sun's on-screen
// position is a compile-time define (SUN_X/SUN_Y in 0..1 UV space). The scene's
// bright pixels (sky/sun) are streaked radially toward that point. Added into the
// linear scene before exposure/tonemap, so it blends like real HDR light.
#if defined(GODRAYS)
#ifndef SUN_X
#define SUN_X 0.5
#endif
#ifndef SUN_Y
#define SUN_Y 0.12
#endif
#ifndef GODRAY_SAMPLES
#define GODRAY_SAMPLES 32
#endif
#ifndef GODRAY_DENSITY
#define GODRAY_DENSITY 0.9
#endif
#ifndef GODRAY_WEIGHT
#define GODRAY_WEIGHT 0.4
#endif
#ifndef GODRAY_DECAY
#define GODRAY_DECAY 0.96
#endif
#ifndef GODRAY_THRESHOLD
#define GODRAY_THRESHOLD 0.55
#endif
vec3 computeGodrays(vec2 uv) {
	vec2 sun = vec2(float(SUN_X), float(SUN_Y));
	vec2 delta = (uv - sun) * (float(GODRAY_DENSITY) / float(GODRAY_SAMPLES));
	vec2 coord = uv;
	float illum = 1.0;
	vec3 sum = vec3(0.0);
	for (int i = 0; i < GODRAY_SAMPLES; i++) {
		coord -= delta;
		vec3 s = srgbToLinear(texture(Texture, clamp(coord, 0.0, 1.0)).rgb);
		float l = luma(s);
		vec3 bright = (l > float(GODRAY_THRESHOLD))
			? s * ((l - float(GODRAY_THRESHOLD)) / max(l, 1e-4))
			: vec3(0.0);
		sum += bright * illum;
		illum *= float(GODRAY_DECAY);
	}
	return sum * (float(GODRAY_WEIGHT) / float(GODRAY_SAMPLES));
}
#endif

// ---- Lens flare (screen-space, masked by actual light at the sun position) ----
// Shares the god-ray sun position (SUN_X/SUN_Y). Crucially, the whole flare is
// scaled by how bright the real scene is at the sun spot, so it only appears when
// sky/sun is actually visible there -- it vanishes over terrain and at night,
// which keeps it from reading as a fake overlay. Added into linear scene light.
#if defined(LENSFLARE)
#ifndef SUN_X
#define SUN_X 0.5
#endif
#ifndef SUN_Y
#define SUN_Y 0.12
#endif
#ifndef FLARE_INTENSITY
#define FLARE_INTENSITY 0.5
#endif
#ifndef FLARE_HALO
#define FLARE_HALO 0.35
#endif
#ifndef FLARE_MASK_THRESHOLD
#define FLARE_MASK_THRESHOLD 0.4
#endif
vec3 computeLensFlare(vec2 uv, vec2 texel) {
	vec2 sun = vec2(float(SUN_X), float(SUN_Y));
	// sample the real scene around the sun -> mask so flare only shows on bright sky
	vec3 sunSample = vec3(0.0);
	for (int i = 0; i < 4; i++) {
		vec2 o = vec2(cos(float(i) * 1.5708), sin(float(i) * 1.5708)) * 6.0 * texel;
		sunSample += srgbToLinear(texture(Texture, clamp(sun + o, 0.0, 1.0)).rgb);
	}
	float sunVis = clamp(luma(sunSample * 0.25) - float(FLARE_MASK_THRESHOLD), 0.0, 1.0);
	if (sunVis <= 0.0) return vec3(0.0);

	vec2 d = uv - sun;
	float dist = length(d);
	vec3 col = vec3(0.0);
	// glow around the sun: tight warm core + wide soft halo
	col += vec3(1.0, 0.95, 0.85) * exp(-dist * dist / (2.0 * 0.02 * 0.02));
	col += vec3(1.0, 0.90, 0.75) * exp(-dist * dist / (2.0 * 0.12 * 0.12)) * float(FLARE_HALO);
	// horizontal anamorphic streak
	float streak = exp(-(d.y * d.y) / (2.0 * 0.006 * 0.006)) * exp(-abs(d.x) * 3.0);
	col += vec3(0.6, 0.7, 1.0) * streak * 0.5;
	// a few tinted ghosts along the sun -> screen-centre axis
	vec2 ghostVec = vec2(0.5) - sun;
	for (int i = 1; i <= 3; i++) {
		vec2 gp = sun + ghostVec * (float(i) * 0.35);
		float gd = length(uv - gp);
		vec3 tint = (i == 1) ? vec3(1.0, 0.6, 0.4)
		          : (i == 2) ? vec3(0.5, 1.0, 0.6)
		                     : vec3(0.5, 0.6, 1.0);
		col += tint * exp(-gd * gd / (2.0 * 0.03 * 0.03)) * 0.15;
	}
	return col * sunVis * float(FLARE_INTENSITY);
}
#endif

// ---- Color grade ----
#if defined(GRADE)
#ifndef SATURATION
#define SATURATION 1.0
#endif
#ifndef CONTRAST
#define CONTRAST 1.0
#endif
#ifndef WB_R
#define WB_R 1.0
#endif
#ifndef WB_G
#define WB_G 1.0
#endif
#ifndef WB_B
#define WB_B 1.0
#endif
vec3 colorGrade(vec3 col) {
	col *= vec3(float(WB_R), float(WB_G), float(WB_B));      // white balance
	float l = luma(col);
	col = mix(vec3(l), col, float(SATURATION));               // saturation
	col = (col - 0.5) * float(CONTRAST) + 0.5;                // contrast about mid
	col = clamp(col, 0.0, 1.0);
#if defined(SPLITTONE)
	// split toning: cool shadows, warm highlights (by luminance)
	float lt = luma(col);
	vec3 shTint = vec3(0.96, 0.99, 1.06);   // cool
	vec3 hiTint = vec3(1.06, 1.00, 0.94);   // warm
	col = clamp(col * mix(shTint, hiTint, smoothstep(0.15, 0.85, lt)), 0.0, 1.0);
#endif
	return col;
}
#endif

#if defined(DITHER)
float ditherNoise(vec2 p) {
	return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
}
#endif

void main() {
	vec2 texel = 1.0 / vec2(textureSize(Texture, 0));

#if defined(SHARPEN)
	vec3 scene = casSharpen(texCoords, texel);
#else
	vec3 scene = texture(Texture, texCoords).rgb;
#endif

	vec3 lin = srgbToLinear(scene);

#if defined(BLOOM)
	lin += computeBloom(texCoords, texel) * float(BLOOM_INTENSITY);
#endif

#if defined(GODRAYS)
#ifndef GODRAY_INTENSITY
#define GODRAY_INTENSITY 0.6
#endif
	lin += computeGodrays(texCoords) * float(GODRAY_INTENSITY);
#endif

#if defined(LENSFLARE)
	lin += computeLensFlare(texCoords, texel);
#endif

	lin *= float(EXPOSURE);

#if defined(TONEMAP_AGX)
	vec3 mapped = tonemapAgX(lin);
#elif defined(TONEMAP_ACES)
	vec3 mapped = tonemapACES(lin);
#else
	vec3 mapped = clamp(lin, 0.0, 1.0);
#endif

#if defined(GRADE)
	mapped = colorGrade(mapped);
#endif

#if defined(VIGNETTE)
#ifndef VIGNETTE_STRENGTH
#define VIGNETTE_STRENGTH 0.28
#endif
#ifndef VIGNETTE_START
#define VIGNETTE_START 0.55
#endif
	float vd = distance(texCoords, vec2(0.5)) * 1.41421356;
	mapped *= 1.0 - float(VIGNETTE_STRENGTH) * smoothstep(float(VIGNETTE_START), 1.0, vd);
#endif

#if defined(DITHER)
	mapped += ditherNoise(gl_FragCoord.xy) * (1.0 / 255.0);
#endif

	FragColor = vec4(clamp(mapped, 0.0, 1.0), 1.0);
}
