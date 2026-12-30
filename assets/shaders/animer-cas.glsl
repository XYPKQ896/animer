//!DESC Animer FidelityFX CAS Super-Resolution
//!HOOK MAIN
//!BIND HOOKED

// Contrast Adaptive Sharpening (CAS) tuned for 2D anime playback in mpv / IINA.
// Enhances soft details while attenuating high-contrast edges to prevent halo ringing.
#define CAS_SHARPNESS 0.65

vec4 hook() {
    vec2 px = HOOKED_pt;
    vec3 a = HOOKED_tex(HOOKED_pos + vec2(-px.x, -px.y)).rgb;
    vec3 b = HOOKED_tex(HOOKED_pos + vec2(  0.0, -px.y)).rgb;
    vec3 c = HOOKED_tex(HOOKED_pos + vec2( px.x, -px.y)).rgb;
    vec3 d = HOOKED_tex(HOOKED_pos + vec2(-px.x,   0.0)).rgb;
    vec3 e = HOOKED_tex(HOOKED_pos).rgb;
    vec3 f = HOOKED_tex(HOOKED_pos + vec2( px.x,   0.0)).rgb;
    vec3 g = HOOKED_tex(HOOKED_pos + vec2(-px.x,  px.y)).rgb;
    vec3 h = HOOKED_tex(HOOKED_pos + vec2(  0.0,  px.y)).rgb;
    vec3 i = HOOKED_tex(HOOKED_pos + vec2( px.x,  px.y)).rgb;

    vec3 mn = min(min(min(d, e), min(f, b)), h);
    vec3 mn2 = min(mn, min(min(a, c), min(g, i)));
    mn += mn2;

    vec3 mx = max(max(max(d, e), max(f, b)), h);
    vec3 mx2 = max(mx, max(max(a, c), max(g, i)));
    mx += mx2;

    vec3 rcpM = 1.0 / max(mx, vec3(1e-5));
    vec3 amp = clamp(min(mn, 2.0 - mx) * rcpM, 0.0, 1.0);
    amp = sqrt(amp);

    float peak = -1.0 / mix(8.0, 5.0, clamp(CAS_SHARPNESS, 0.0, 1.0));
    vec3 w = amp * peak;
    vec3 rcpW = 1.0 / (1.0 + 4.0 * w);

    vec3 outRgb = clamp((b * w + d * w + f * w + h * w + e) * rcpW, 0.0, 1.0);
    return vec4(outRgb, 1.0);
}
