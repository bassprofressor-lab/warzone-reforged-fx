// diffuse component of light by Lambertian reflectance
float lambertTerm(vec3 normal, vec3 lightVec) {
	return max( dot( normal, lightVec ), 0.0f);
}

// specular component of light by Blinn-Phong BRDF
float blinnTerm(vec3 normal, vec3 halfVector, float specularMap, float reflectionValue)
{
	float blinnTerm = dot(normal, halfVector);
	float specularReflection = reflectionValue * (1.0f - specularMap * specularMap);
	return clamp(pow(blinnTerm, specularReflection), 0.0f, 1.0f);
}

// --- Physically-based specular (GGX / Cook-Torrance), injected mod ---
// No view vector is interpolated, so it is reconstructed from the (already
// available) half-vector H, light dir L and normal N: since H = normalize(L+V)
// for unit L,V, we have V = 2*(L.H)*H - L, hence N.V = 2*(L.H)(N.H) - N.L.
// Returns the outgoing specular radiance factor (D*G*F/(4*N.V)); the caller
// still multiplies by the (shadowed) N.L cosine, matching the stock structure.
float ggxSpecular(vec3 N, vec3 H, vec3 L, float roughness, float f0)
{
	float NdotH = clamp(dot(N, H), 0.0, 1.0);
	float NdotL = max(dot(N, L), 0.0);
	float LdotH = clamp(dot(L, H), 0.0, 1.0);
	float NdotV = clamp(2.0 * LdotH * NdotH - NdotL, 1e-3, 1.0);

	float a  = max(roughness * roughness, 1e-3);
	float a2 = a * a;

	// GGX / Trowbridge-Reitz normal distribution
	float dd = (NdotH * NdotH) * (a2 - 1.0) + 1.0;
	float D  = a2 / (3.14159265 * dd * dd);

	// Smith geometry (Schlick-GGX), height-correlated-ish
	float k  = a * 0.5;
	float gv = NdotV / (NdotV * (1.0 - k) + k);
	float gl = NdotL / (NdotL * (1.0 - k) + k);
	float G  = gv * gl;

	// Fresnel-Schlick
	float F  = f0 + (1.0 - f0) * pow(1.0 - LdotH, 5.0);

	// N.L is supplied by the caller, so return radiance/N.L = D*G*F/(4*N.V).
	// Clamp to tame grazing-angle fireflies.
	return min((D * G * F) / max(4.0 * NdotV, 1e-3), 8.0);
}
