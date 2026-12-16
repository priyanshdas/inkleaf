
import { mkdir, readFile, writeFile } from "node:fs/promises";

const required = [
  "MS_TENANT_ID",
  "MS_CLIENT_ID",
  "MS_CLIENT_SECRET",
  "MS_STORE_ID",
];

for (const name of required) {
  if (!process.env[name]) {
    throw new Error(`Missing environment variable: ${name}`);
  }
}

function formatDate(date) {
  return `${date.getUTCMonth() + 1}/${date.getUTCDate()}/${date.getUTCFullYear()}`;
}

async function requestJson(url, options = {}) {
  const response = await fetch(url, options);
  const body = await response.text();

  if (!response.ok) {
    throw new Error(
      `HTTP ${response.status}: ${body.slice(0, 1000)}`
    );
  }

  try {
    return JSON.parse(body);
  } catch {
    throw new Error("Microsoft returned invalid JSON.");
  }
}

async function getAccessToken() {
  const tenantId = process.env.MS_TENANT_ID;

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: process.env.MS_CLIENT_ID,
    client_secret: process.env.MS_CLIENT_SECRET,
    resource: "https://manage.devcenter.microsoft.com",
  });

  const result = await requestJson(
    `https://login.microsoftonline.com/${tenantId}/oauth2/token`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    }
  );

  if (!result.access_token) {
    throw new Error("Microsoft did not return an access token.");
  }

  return result.access_token;
}

async function getAnalytics(token) {
  const end = new Date();
  const start = new Date(
    end.getTime() - 89 * 24 * 60 * 60 * 1000
  );

  const url = new URL(
    "https://manage.devcenter.microsoft.com/v1.0/my/analytics/funnel"
  );

  url.searchParams.set("applicationId", process.env.MS_STORE_ID);
  url.searchParams.set("startDate", formatDate(start));
  url.searchParams.set("endDate", formatDate(end));

  return requestJson(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
  });
}

function createBadge(label, value) {
  const labelWidth = Math.ceil(label.length * 6.2 + 16);
  const valueWidth = Math.ceil(value.length * 7 + 16);
  const width = labelWidth + valueWidth;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20" role="img" aria-label="${label}: ${value}">
<title>${label}: ${value}</title>
<linearGradient id="b" x2="0" y2="100%">
<stop offset="0" stop-color="#bbb" stop-opacity=".1"/>
<stop offset="1" stop-opacity=".1"/>
</linearGradient>
<clipPath id="a"><rect width="${width}" height="20" rx="3"/></clipPath>
<g clip-path="url(#a)">
<rect width="${labelWidth}" height="20" fill="#555"/>
<rect x="${labelWidth}" width="${valueWidth}" height="20" fill="#0078D4"/>
<rect width="${width}" height="20" fill="url(#b)"/>
</g>
<g fill="#fff" text-anchor="middle" font-family="Verdana,Arial,sans-serif" font-size="11">
<text x="${labelWidth / 2}" y="14">${label}</text>
<text x="${labelWidth + valueWidth / 2}" y="14">${value}</text>
</g>
</svg>`;
}

async function saveBadge(filename, label, value) {
  const path = `badges/${filename}`;
  const content = createBadge(label, value);

  await mkdir("badges", { recursive: true });

  let existing = "";

  try {
    existing = await readFile(path, "utf8");
  } catch {
    // Badge does not exist yet.
  }

  if (existing !== content) {
    await writeFile(path, content);
    console.log(`Updated ${path}`);
  } else {
    console.log(`${path} is already current`);
  }
}

function formatMetric(value) {
  return value === null
    ? "N/A"
    : value.toLocaleString("en-US");
}

const token = await getAccessToken();
const result = await getAnalytics(token);

if (!Array.isArray(result.Value)) {
  throw new Error("Unexpected Microsoft analytics response.");
}

// Preserve missing metrics instead of treating them as zero.
const metrics = new Map();

for (const row of result.Value) {
  const metricType = String(row.MetricType ?? "")
    .trim()
    .toLowerCase();

  const userCount = Number(row.UserCount);

  console.log(
    `Received metric: ${row.MetricType} = ${row.UserCount}`
  );

  if (metricType && Number.isFinite(userCount)) {
    metrics.set(metricType, userCount);
  }
}

const getMetric = (name) =>
  metrics.has(name) ? metrics.get(name) : null;

const pageViews = getMetric("pageview");
const installs = getMetric("install");
const acquisitions = getMetric("acquisition");
const usage = getMetric("usage");

const conversion =
  pageViews !== null &&
  installs !== null &&
  pageViews > 0
    ? `${((installs / pageViews) * 100).toFixed(2)}%`
    : "N/A";

console.log("\nMicrosoft Store Analytics (90 days):");
console.log({
  pageViews,
  installs,
  acquisitions,
  usage,
  conversion,
});

if (acquisitions === null) {
  console.warn(
    "Acquisition metric was not returned by Microsoft. Badge will show N/A."
  );
}

if (usage === null) {
  console.warn(
    "Usage metric was not returned by Microsoft."
  );
}

await saveBadge(
  "store-page-views.svg",
  "Store page views (90d)",
  formatMetric(pageViews)
);

await saveBadge(
  "store-installs.svg",
  "Store installs (90d)",
  formatMetric(installs)
);

await saveBadge(
  "store-acquisitions.svg",
  "Store acquisitions (90d)",
  formatMetric(acquisitions)
);

await saveBadge(
  "store-conversion.svg",
  "Store conversion (90d)",
  conversion
);
