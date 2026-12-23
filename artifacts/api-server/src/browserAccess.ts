import { createHash, randomBytes } from "node:crypto";
import type { RequestHandler } from "express";

// Only known dashboard navigations may issue a device cookie. API, asset
// and unknown paths keep their machine-readable challenge.
const dashboardRoutes = new Set([
  "/", "/data", "/research", "/trades", "/decisions", "/settings",
  "/diagnostics", "/help", "/setup", "/signals", "/v3-backend",
]);

// Approve only the fingerprint shown on the owner's own browser via Railway.
// The corresponding browser key stays in an HTTP-only, host-bound cookie.
export const browserAccess: RequestHandler = (req, res, next) => {
  if (!process.env.RAILWAY_PROJECT_ID && process.env.NODE_ENV !== "production") return next();
  res.set("Cache-Control", "private, no-store");
  res.set("Referrer-Policy", "no-referrer");
  res.set("X-Content-Type-Options", "nosniff");
  res.set("X-Frame-Options", "DENY");
  res.set("Strict-Transport-Security", "max-age=31536000");
  if (req.method === "GET" && req.path === "/api/healthz") {
    res.json({ status: "ok" });
    return;
  }
  const host = req.headers.host;
  if (!host || (req.headers.origin && req.headers.origin !== "https://" + host) ||
      (!["GET", "HEAD"].includes(req.method) && req.headers.origin !== "https://" + host)) {
    res.sendStatus(403);
    return;
  }
  const cookieName = "__Host-deriv_device";
  const existing = req.headers.cookie?.split(/;\s*/).find(c => c.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  const valid = existing && /^[a-f0-9]{64}$/.test(existing);
  const key = valid && existing ? existing : randomBytes(32).toString("hex");
  const fingerprint = createHash("sha256").update(key).digest("hex");
  const approved = [process.env.DERIV_BROWSER_SHA256, process.env.DERIV_BROWSER_ADDITIONAL_SHA256]
    .flatMap(value => value?.split(",").map(s => s.trim()) ?? []);
  if (valid && approved.includes(fingerprint)) return next();
  const route = req.path.length > 1 ? req.path.replace(/\/$/, "") : req.path;
  if (req.method !== "GET" || !dashboardRoutes.has(route)) {
    res.status(401).json({ error: "Browser approval required" });
    return;
  }
  if (!valid) res.cookie(cookieName, key, { secure: true, httpOnly: true, sameSite: "lax", path: "/", maxAge: 30 * 86400000 });
  res.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  res.status(401).type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1"><title>Browser approval · Deriv Research</title>
  <style>
    *{box-sizing:border-box}body{background:#0e1120;color:#edf6ff;font:16px/1.55 system-ui;margin:0}
    main{max-width:34rem;margin:clamp(1.25rem,12vh,8rem) auto;padding:1.5rem}
    small{color:#59dac6;font-weight:650;letter-spacing:.1em}h1{font-size:1.65rem;line-height:1.25}
    code{display:block;user-select:all;overflow-wrap:anywhere;color:#edf6ff;background:#192236;
    border:1px solid #344159;padding:1rem;border-radius:.6rem;font-size:.94rem}
    p{color:#b5c4d3}a{display:inline-block;color:#082622;background:#59dac6;border-radius:.5rem;
    padding:.65rem 1rem;text-decoration:none;font-weight:650}a:focus-visible{outline:3px solid #fff}
  </style>
  <main><small>DERIV RESEARCH</small><h1>Browser approval required</h1>
  <p>This browser needs approval before it can open the dashboard. If you own this project, copy the fingerprint below and send it in your private Codex chat to approve this browser.</p>
  <strong>Browser fingerprint</strong>
  <code>${fingerprint}</code>
  <p>Only approve a fingerprint from your own browser. Never share cookies or API keys.</p>
  <a href="${route}">Check access again</a>
  <p>After approval, use this button to return to ${route === "/data" ? "Data" : "the app"} in the same browser.</p></main></html>`);
};
