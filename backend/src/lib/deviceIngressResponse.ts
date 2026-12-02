import type { RequestHandler } from "express";
import { isDeviceIngressPath } from "./deviceIngressPolicy";

/**
 * Header-only trim for the four device-credential routes (issue #589). The
 * tracker reads six headers and pays for every other byte on a metered SIM, so
 * these responses drop the browser-only extras: the helmet headers except
 * `X-Content-Type-Options`, CORS, `X-Powered-By` and the ETag. `ratelimit-*` is
 * switched off in the ingress limiters. The body, `Content-Length`,
 * `Content-Type`, `Cache-Control: no-store`, `Retry-After` and the `X-Eki-*`
 * timing headers are untouched. Mount before helmet and CORS.
 */
export function createDeviceIngressHeaderTrim(passThrough: RequestHandler[]): RequestHandler {
  return (req, res, next) => {
    if (!isDeviceIngressPath(req.method, req.originalUrl.split("?")[0])) {
      let index = 0;
      const step = (error?: unknown): void => {
        if (error) { next(error as Error); return; }
        const handler = passThrough[index++];
        if (!handler) { next(); return; }
        handler(req, res, step);
      };
      step();
      return;
    }
    res.removeHeader("X-Powered-By");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const setHeader = res.setHeader.bind(res);
    res.setHeader = ((name: string, value: Parameters<typeof setHeader>[1]) =>
      name.toLowerCase() === "etag" ? res : setHeader(name, value)) as typeof res.setHeader;
    next();
  };
}
