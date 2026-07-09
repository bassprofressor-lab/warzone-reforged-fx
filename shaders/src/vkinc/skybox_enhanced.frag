#version 450

// Warzone 2100 - enhanced skybox fragment shader.
// The skybox vert only passes uv + fog (no world direction), so enhancement is
// purely content-based: it reshapes the sampled sky texel. Output stays in the
// scene's sRGB-display space (it feeds the world_to_screen tonemap pass).
//
// Compile-time switches (glslangValidator -D...):
//   SKY_CONTRAST(1.12)  SKY_SATURATION(1.15)  SKY_BRIGHTNESS(1.0)
//   SKY_TINT_R(0.98) SKY_TINT_G(1.0) SKY_TINT_B(1.07)   (subtle cool atmosphere)
//   SKY_STAR_BOOST(1.6) SKY_STAR_THRESHOLD(0.6)         (make bright stars pop)

layout(std140, set = 0, binding = 0) uniform cbuffer
{
	mat4 transform_matrix;
	vec4 color;
	vec4 fog_color;
	int fog_enabled;
};
layout(set = 1, binding = 0) uniform sampler2D theTexture;

layout(location = 0) in vec2 uv;
layout(location = 1) in vec4 fog;

layout(location = 0) out vec4 FragColor;

#ifndef SKY_CONTRAST
#define SKY_CONTRAST 1.12
#endif
#ifndef SKY_SATURATION
#define SKY_SATURATION 1.15
#endif
#ifndef SKY_BRIGHTNESS
#define SKY_BRIGHTNESS 1.0
#endif
#ifndef SKY_TINT_R
#define SKY_TINT_R 0.98
#endif
#ifndef SKY_TINT_G
#define SKY_TINT_G 1.0
#endif
#ifndef SKY_TINT_B
#define SKY_TINT_B 1.07
#endif
#ifndef SKY_STAR_BOOST
#define SKY_STAR_BOOST 1.6
#endif
#ifndef SKY_STAR_THRESHOLD
#define SKY_STAR_THRESHOLD 0.6
#endif

float skyLuma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

// ---- Procedural clouds (static; no time uniform available in skybox pass) ----
// Applied in the skybox's own uv space, so clouds are dome-locked and turn with
// the camera. Gated behind SKY_CLOUDS so the skybox can be rebuilt without them.
#if defined(SKY_CLOUDS)
#ifndef SKY_CLOUD_COVER
#define SKY_CLOUD_COVER 0.42     // 0..1, higher = more sky covered
#endif
#ifndef SKY_CLOUD_SHARP
#define SKY_CLOUD_SHARP 0.18     // cloud edge softness
#endif
#ifndef SKY_CLOUD_FREQ
#define SKY_CLOUD_FREQ 5.0       // horizontal tiling frequency
#endif
#ifndef SKY_CLOUD_STRENGTH
#define SKY_CLOUD_STRENGTH 0.55  // how strongly clouds overwrite the sky
#endif
#ifndef SKY_CLOUD_HORIZON
#define SKY_CLOUD_HORIZON 0.30   // fade clouds in above this uv.y (keep horizon clear)
#endif
float skyHash(vec2 p) {
	p = fract(p * vec2(123.34, 456.21));
	p += dot(p, p + 45.32);
	return fract(p.x * p.y);
}
float skyVNoise(vec2 p) {
	vec2 i = floor(p), f = fract(p);
	f = f * f * (3.0 - 2.0 * f);
	float a = skyHash(i), b = skyHash(i + vec2(1, 0));
	float c = skyHash(i + vec2(0, 1)), d = skyHash(i + vec2(1, 1));
	return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float skyFbm(vec2 p) {
	float v = 0.0, amp = 0.5;
	for (int i = 0; i < 5; i++) { v += amp * skyVNoise(p); p *= 2.0; amp *= 0.5; }
	return v;
}
vec3 applyClouds(vec3 col, vec2 uv) {
	float horizon = smoothstep(float(SKY_CLOUD_HORIZON), float(SKY_CLOUD_HORIZON) + 0.35, uv.y);
	float n = skyFbm(uv * vec2(float(SKY_CLOUD_FREQ), float(SKY_CLOUD_FREQ) * 0.5));
	float cover = smoothstep(1.0 - float(SKY_CLOUD_COVER) - float(SKY_CLOUD_SHARP),
	                         1.0 - float(SKY_CLOUD_COVER) + float(SKY_CLOUD_SHARP), n);
	cover *= horizon * float(SKY_CLOUD_STRENGTH);
	// cloud brightness follows the sky's own brightness (dark at night, bright by day)
	float skyBright = clamp(skyLuma(col) * 1.5 + 0.15, 0.0, 1.2);
	vec3 cloudCol = vec3(0.95, 0.96, 1.0) * skyBright;
	return mix(col, cloudCol, cover);
}
#endif

vec3 enhanceSky(vec3 col) {
	// brightness + cool atmospheric tint
	col *= float(SKY_BRIGHTNESS) * vec3(float(SKY_TINT_R), float(SKY_TINT_G), float(SKY_TINT_B));

	// saturation about luma
	float l = skyLuma(col);
	col = mix(vec3(l), col, float(SKY_SATURATION));

	// contrast about mid-gray (deepens the night sky, richer gradients)
	col = (col - 0.5) * float(SKY_CONTRAST) + 0.5;
	col = max(col, 0.0);

	// star / highlight boost: lift only the brightest specks so stars sparkle
	float lb = skyLuma(col);
	float starMask = smoothstep(float(SKY_STAR_THRESHOLD), 1.0, lb);
	col += col * starMask * (float(SKY_STAR_BOOST) - 1.0);

	return col;
}

void main()
{
	vec4 resultingColor = texture(theTexture, uv) * color;

	resultingColor.rgb = enhanceSky(resultingColor.rgb);

#if defined(SKY_CLOUDS)
	resultingColor.rgb = applyClouds(resultingColor.rgb, uv);
#endif

	if(fog_enabled > 0)
	{
		resultingColor = mix(resultingColor, vec4(fog.xyz, 1), fog.w);
	}

	FragColor = resultingColor;
}
