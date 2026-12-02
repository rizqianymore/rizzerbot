import crypto from "node:crypto";
import { getRandomDevice } from "./devices.js";

const WEBGL_PROFILES = [
  { vendor: "Google Inc. (NVIDIA)", renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)" },
  { vendor: "Google Inc. (Intel)", renderer: "ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)" },
  { vendor: "Google Inc. (AMD)", renderer: "ANGLE (AMD, AMD Radeon RX 6600 XT Direct3D11 vs_5_0 ps_5_0, D3D11)" },
  { vendor: "Google Inc. (Apple)", renderer: "ANGLE (Apple, Apple M1, OpenGL 4.1)" },
];

const HARDWARE_PROFILES = [
  { cores: 4, memory: 4 },
  { cores: 8, memory: 8 },
  { cores: 12, memory: 16 },
  { cores: 16, memory: 16 },
];

const TIMEZONES = ["Asia/Jakarta", "Asia/Makassar", "Asia/Singapore"];

export class FingerprintManager {
  constructor() {
    this.domainProfiles = new Map();
  }

  generateFingerprint(domain = "") {
    if (domain && this.domainProfiles.has(domain)) {
      return this.domainProfiles.get(domain);
    }

    const device = getRandomDevice("desktop");
    const webgl = WEBGL_PROFILES[Math.floor(Math.random() * WEBGL_PROFILES.length)];
    const hw = HARDWARE_PROFILES[Math.floor(Math.random() * HARDWARE_PROFILES.length)];
    const timezone = TIMEZONES[Math.floor(Math.random() * TIMEZONES.length)];
    const canvasNoise = (crypto.randomBytes(1)[0] % 5) - 2; // -2..2 subtle pixel delta

    const fp = {
      id: crypto.randomUUID(),
      userAgent: device.userAgent,
      viewport: device.viewport || { width: 1280, height: 800 },
      webgl,
      cores: hw.cores,
      memory: hw.memory,
      languages: ["id-ID", "id", "en-US", "en"],
      timezone,
      canvasNoise,
    };

    if (domain) {
      if (this.domainProfiles.size > 200) {
        const oldest = this.domainProfiles.keys().next().value;
        if (oldest) this.domainProfiles.delete(oldest);
      }
      this.domainProfiles.set(domain, fp);
    }

    return fp;
  }

  rotateFingerprint(domain = "") {
    if (domain) this.domainProfiles.delete(domain);
    return this.generateFingerprint(domain);
  }

  async applyToPage(page, fp) {
    const profile = fp || this.generateFingerprint();
    await page.setViewport(profile.viewport);
    await page.setUserAgent(profile.userAgent);
    try {
      await page.emulateTimezone(profile.timezone);
    } catch (_) { }

    await page.evaluateOnNewDocument((p) => {
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
      window.chrome = { runtime: {}, loadTimes: () => { }, csi: () => { }, app: {} };
      Object.defineProperty(navigator, "plugins", { get: () => [1, 2, 3, 4, 5] });
      Object.defineProperty(navigator, "languages", { get: () => p.languages });
      Object.defineProperty(navigator, "hardwareConcurrency", { get: () => p.cores });
      Object.defineProperty(navigator, "deviceMemory", { get: () => p.memory });

      try {
        const getParam = WebGLRenderingContext.prototype.getParameter;
        WebGLRenderingContext.prototype.getParameter = function (param) {
          if (param === 37445) return p.webgl.vendor;
          if (param === 37446) return p.webgl.renderer;
          return getParam.call(this, param);
        };
      } catch (_) { }

      try {
        const originalGetImageData = CanvasRenderingContext2D.prototype.getImageData;
        CanvasRenderingContext2D.prototype.getImageData = function (...args) {
          const img = originalGetImageData.apply(this, args);
          if (img?.data?.length && p.canvasNoise) {
            img.data[0] = Math.max(0, Math.min(255, img.data[0] + p.canvasNoise));
          }
          return img;
        };
      } catch (_) { }

      try {
        const originalQuery = window.navigator.permissions.query;
        window.navigator.permissions.query = (parameters) =>
          parameters.name === "notifications"
            ? Promise.resolve({ state: Notification.permission })
            : originalQuery(parameters);
      } catch (_) { }
    }, profile);

    return profile;
  }
}

export const fingerprintManager = new FingerprintManager();
