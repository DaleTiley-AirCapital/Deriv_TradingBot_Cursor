import { createHash, randomBytes } from "node:crypto";
import type { RequestHandler } from "express";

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
  const approved = process.env.DERIV_BROWSER_SHA256?.split(",").map(s => s.trim()) ?? [];
  if (valid && approved.includes(fingerprint)) return next();
  if (req.path !== "/" || req.method !== "GET") {
    res.status(401).json({ error: "Browser approval required" });
    return;
  }
  if (!valid) res.cookie(cookieName, key, { secure: true, httpOnly: true, sameSite: "lax", path: "/", maxAge: 30 * 86400000 });
  res.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  res.status(401).type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1"><title>Browser approval · Deriv Research</title>
  <style>body{background:#0f1825;color:#edf6ff;font:16px/1.6 system-ui;margin:0}main{max-width:36rem;margin:12vh auto;padding:2rem}small,a{color:#59dac6}code{display:block;overflow-wrap:anywhere;color:#dce9fa;background:#182939;padding:1rem;border-radius:.5rem}p{color:#b5c4d3}</style>
  <main><small>DERIV RESEARCH</small><h1>Browser approval required</h1>
  <p>This device needs approval from the Railway project owner. Only approve a fingerprint you see on your own device.</p>
  <code>${fingerprint}</code><p>After approval, refresh this page.</p><a href="/">Check access</a></main></html>`);
};
