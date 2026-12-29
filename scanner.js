const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const GROUP = process.argv[2] || "indonesia";
const CONFIG_PATH = path.resolve(`${GROUP}.json`);
const OUTPUT_PATH = path.resolve(`${GROUP}.m3u`);

const MAX_PARALLEL = Number(process.env.SCAN_CONCURRENCY || 1);
const RETRIES = Number(process.env.SCAN_RETRIES || 1);
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function parseStreamInfVariants(manifestText, baseUrl) {
  const variants = [];
  const lines = manifestText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;

    const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
    const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
    const bandwidth = bwMatch ? Number(bwMatch[1]) : 0;
    const width = resMatch ? Number(resMatch[1]) : 0;
    const height = resMatch ? Number(resMatch[2]) : 0;
    const pixels = width * height;

    let uri = "";
    for (let j = i + 1; j < lines.length; j++) {
      const candidate = lines[j].trim();
      if (!candidate || candidate.startsWith("#")) continue;
      uri = candidate;
      break;
    }

    if (uri) {
      try {
        const resolved = new URL(uri, baseUrl).toString();
        variants.push({ url: resolved, bandwidth, width, height, pixels });
      } catch (_) {}
    }
  }
  return variants;
}

function extractUrlScore(url) {
  const res = url.match(/(\d{3,4})x(\d{3,4})/);
  if (res) return Number(res[1]) * Number(res[2]) * 1000;
  const avc = url.match(/avc1_(\d+)/i);
  if (avc) return Number(avc[1]);
  const bw = url.match(/bandwidth=(\d+)/i);
  return bw ? Number(bw[1]) : 0;
}

function isLikelyAdOrNoise(url) {
  return /(?:^|[?&/_-])(ad|ads|preroll|midroll|vast|slate|bumper|blackout)(?:[?&/_-]|$)/i.test(
    url
  );
}

function pickBestLinks(candidates) {
  const filtered = candidates.filter(
    (c) =>
      c.url &&
      c.url.includes(".m3u8") &&
      !c.url.includes(".ts") &&
      !isLikelyAdOrNoise(c.url)
  );
  if (!filtered.length) return [];

  const variants = filtered.filter((c) => c.fromMaster);
  const pool = variants.length ? variants : filtered;

  const dedup = new Map();
  for (const item of pool) {
    const score =
      (item.pixels || 0) * 1e9 +
      (item.bandwidth || 0) +
      extractUrlScore(item.url);
    const prev = dedup.get(item.url);
    if (!prev || score > prev.score) {
      dedup.set(item.url, { ...item, score });
    }
  }

  const ranked = [...dedup.values()].sort((a, b) => b.score - a.score);
  const top = ranked[0];
  return [
    {
      url: top.url,
      label: top.height ? `${top.height}p` : "BEST",
      score: top.score,
    },
  ];
}

async function scanOne(context, item, groupName) {
  const referer = item.headers?.Referer || item.referer || "";
  const forcePlay = Boolean(item.forcePlay);
  const blockMedia = item.blockMedia ?? !forcePlay;

  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    const page = await context.newPage();
    const candidates = [];
    const pendingReads = [];

    await page.route("**/*", (route) => {
      const type = route.request().resourceType();
      const blocked = blockMedia ? ["image", "font", "media"] : ["image", "font"];
      if (blocked.includes(type)) return route.abort();
      return route.continue();
    });

    page.on("response", (res) => {
      const url = res.url();
      if (!url.includes(".m3u8")) return;

      candidates.push({ url, fromMaster: false, bandwidth: 0, pixels: 0, height: 0 });

      if (res.status() >= 200 && res.status() < 300) {
        const p = res
          .text()
          .then((body) => {
            if (!body.includes("#EXT-X-STREAM-INF")) return;
            const vars = parseStreamInfVariants(body, url);
            for (const v of vars) {
              candidates.push({ ...v, fromMaster: true });
            }
          })
          .catch(() => {});
        pendingReads.push(p);
      }
    });

    try {
      if (attempt > 0) {
        await new Promise((r) => setTimeout(r, 3000 * attempt));
      }
      if (referer) {
        await page.setExtraHTTPHeaders({ Referer: referer });
      }
      await page.goto(item.url, { waitUntil: "domcontentloaded", timeout: 25000 });
      await page.waitForTimeout(forcePlay ? 8000 : 9000);

      if (forcePlay) {
        await page.evaluate(() => {
          const selectors = [
            ".jw-icon-display",
            ".jw-display-icon-container",
            "button[aria-label*='play' i]",
            ".vjs-big-play-button",
          ];
          for (const sel of selectors) {
            const el = document.querySelector(sel);
            if (el) {
              el.click();
              break;
            }
          }
          document.querySelectorAll("video").forEach((v) => {
            v.muted = true;
            v.play().catch(() => {});
          });
        });
        await page.waitForTimeout(12000);
      }

      await Promise.allSettled(pendingReads);

      const links = pickBestLinks(candidates);
      if (links.length) {
        console.log(
          `✅ [${groupName}] ${item.name} -> ${links[0].label}`
        );
        return { item, links };
      }
    } catch (err) {
      console.warn(
        `⚠️ [${groupName}] ${item.name} attempt ${attempt + 1}: ${err.message}`
      );
    } finally {
      await page.close().catch(() => {});
    }
  }

  console.log(`❌ [${groupName}] ${item.name} gagal`);
  return { item, links: [] };
}

function normalizeEntries(rawJson) {
  if (Array.isArray(rawJson)) return rawJson;
  return Object.entries(rawJson).map(([url, conf]) => ({
    url,
    id: conf.id || conf.name,
    ...conf,
  }));
}

function buildM3U(entries, groupName) {
  const lines = ["#EXTM3U"];
  const byChannel = new Map();

  for (const { item, links } of entries) {
    if (!links.length) continue;
    const top = links[0];
    const key = String(item.id || item.name || "").trim().toUpperCase();
    const prev = byChannel.get(key);
    if (!prev || (top.score || 0) > (prev.entry.score || 0)) {
      byChannel.set(key, { item, entry: top });
    }
  }

  for (const { item, entry } of byChannel.values()) {
    const referer = item.headers?.Referer || item.referer || "";
    const ua = item.userAgent || DEFAULT_UA;
    const title = `${item.name} (${entry.label})`;
    const attrs = [
      `tvg-id="${item.id || item.name}"`,
      `group-title="${groupName.toUpperCase()}"`,
    ];
    if (item.logo) attrs.push(`tvg-logo="${item.logo}"`);

    lines.push(`#EXTINF:-1 ${attrs.join(" ")},${title}`);
    if (referer) lines.push(`#EXTVLCOPT:http-referrer=${referer}`);
    lines.push(`#EXTVLCOPT:http-user-agent=${ua}`);
    lines.push("#KODIPROP:inputstream=inputstream.adaptive");
    lines.push("#KODIPROP:inputstreamaddon=inputstream.adaptive");
    lines.push("#KODIPROP:inputstream.adaptive.manifest_type=hls");
    lines.push(entry.url);
  }

  return `${lines.join("\n")}\n`;
}

async function runPool(items, worker, concurrency) {
  const results = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, next)
  );
  return results;
}

(async () => {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error(`Config tidak ditemukan: ${CONFIG_PATH}`);
    process.exit(1);
  }

  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  const items = normalizeEntries(raw);

  const browser = await chromium.launch({
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--mute-audio",
      "--disable-blink-features=AutomationControlled",
    ],
  });

  try {
    const context = await browser.newContext({ userAgent: DEFAULT_UA });
    const results = await runPool(
      items,
      (item) => scanOne(context, item, GROUP),
      MAX_PARALLEL
    );

    const validCount = results.filter((r) => r.links.length > 0).length;
    if (!validCount) {
      console.log("⚠️ Tidak ada channel yang berhasil, file output tidak ditimpa.");
      return;
    }

    fs.writeFileSync(OUTPUT_PATH, buildM3U(results, GROUP), "utf8");
    console.log(
      `🎉 ${OUTPUT_PATH} selesai (${validCount}/${items.length} channel)`
    );
  } finally {
    await browser.close().catch(() => {});
  }
})();