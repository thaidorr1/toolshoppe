const DEFAULT_SERVER_URL = "https://toolshoppe.onrender.com";
const DEFAULT_BRIDGE_SECRET = "thanhcong123@";

let isPolling = false;
let pollAbortController = null;
let currentConfig = {
  serverUrl: DEFAULT_SERVER_URL,
  bridgeSecret: DEFAULT_BRIDGE_SECRET,
  bridgeToken: "",
};

const POLL_WAIT_SECONDS = 12;
const POLL_CLIENT_TIMEOUT_MS = 16000;

function abortActivePolls() {
  try {
    if (pollAbortController) pollAbortController.abort();
  } catch {
    // ignore
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeServerUrl(raw) {
  const cleaned = String(raw || "").trim().replace(/\/+$/, "");
  return cleaned || DEFAULT_SERVER_URL;
}

function normalizeBridgeToken(raw) {
  return String(raw || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
}

async function loadBridgeConfig() {
  try {
    const stored = await chrome.storage.local.get(["serverUrl", "bridgeSecret", "bridgeToken"]);
    currentConfig = {
      serverUrl: normalizeServerUrl(stored.serverUrl),
      bridgeSecret:
        typeof stored.bridgeSecret === "string"
          ? stored.bridgeSecret.trim()
          : DEFAULT_BRIDGE_SECRET,
      bridgeToken: normalizeBridgeToken(stored.bridgeToken),
    };
  } catch {
    currentConfig = {
      serverUrl: DEFAULT_SERVER_URL,
      bridgeSecret: DEFAULT_BRIDGE_SECRET,
      bridgeToken: "",
    };
  }
  return currentConfig;
}

function buildBridgeHeaders(extra = {}) {
  const headers = { ...extra };
  if (currentConfig.bridgeSecret) {
    headers["X-Bridge-Secret"] = currentConfig.bridgeSecret;
  }
  if (currentConfig.bridgeToken) {
    headers["X-Bridge-Token"] = currentConfig.bridgeToken;
  }
  return headers;
}

async function postBridgeResult(taskId, results, error = null) {
  try {
    const resultUrl = `${currentConfig.serverUrl}/api/bridge/result`;
    await fetch(resultUrl, {
      method: "POST",
      headers: buildBridgeHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        task_id: taskId,
        results: results ?? null,
        error: error ? String(error) : null,
      }),
    });
  } catch (err) {
    console.warn("[ShopeeBridge] Failed to post result:", err);
  }
}

const OFFER_PAGE_URL = "https://affiliate.shopee.vn/offer/product_offer";

function waitForTabReady(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve();
    };
    const onUpdated = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === "complete") {
        done();
      }
    };
    const timer = setTimeout(done, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId, (t) => {
      if (!chrome.runtime.lastError && t && t.status === "complete" && !t.discarded) {
        done();
      }
    });
  });
}

async function findShopeeAffiliateTab() {
  const tabs = await chrome.tabs.query({ url: "https://affiliate.shopee.vn/*" });
  if (!tabs || tabs.length === 0) {
    return null;
  }
  const offerTab = tabs.find((t) => (t.url || "").includes("/offer/product_offer"));
  return offerTab || tabs[0];
}

async function ensureAwakeShopeeTab(forceReload = false) {
  let tab = await findShopeeAffiliateTab();
  if (!tab || !tab.id) {
    tab = await chrome.tabs.create({ url: OFFER_PAGE_URL, active: false });
    if (!tab || !tab.id) return null;
    await waitForTabReady(tab.id, 20000);
    await sleep(1200);
    return tab;
  }

  if (tab.discarded || forceReload) {
    try {
      await chrome.tabs.reload(tab.id);
      await waitForTabReady(tab.id, 20000);
      await sleep(1200);
    } catch {
      // Fallback: open a fresh offer tab
      tab = await chrome.tabs.create({ url: OFFER_PAGE_URL, active: false });
      if (tab && tab.id) {
        await waitForTabReady(tab.id, 20000);
        await sleep(1200);
      }
    }
  }
  return tab;
}

// Executed inside the MAIN world of affiliate.shopee.vn so Shopee's native JS SDK signs x-sap-ri & x-sap-sec
async function runInPageSearch(keywords, limit) {
  const pageLimit = Math.min(50, Math.max(50, Number(limit) || 50));

  // Fetch a single page using Shopee Affiliate's default relevance order (sort_type=1)
  const fetchPage = async (kw, pageIndex) => {
    const pageOffset = pageIndex * pageLimit;
    const url =
      "/api/v3/offer/product/list" +
      "?list_type=0&keyword=" +
      encodeURIComponent(kw) +
      "&sort_type=1" +
      "&page_offset=" +
      pageOffset +
      "&page_limit=" +
      pageLimit +
      "&client_type=1";

    try {
      const resp = await fetch(url, {
        method: "GET",
        credentials: "include",
        headers: {
          "Affiliate-Program-Type": "1",
          Accept: "application/json",
        },
      });
      const text = await resp.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      return {
        status: resp.status,
        url: resp.url || location.href,
        data,
        text: text.slice(0, 300),
      };
    } catch (err) {
      return {
        status: 0,
        url: location.href,
        data: null,
        text: String(err),
      };
    }
  };

  // Run ALL keywords in parallel, and for multi-page keywords fetch pages 0..2 in parallel via Promise.all
  const kwList = Array.isArray(keywords) ? keywords : [];
  const outputs = await Promise.all(
    kwList.map(async (kw, i) => {
      const maxPages = i === 0 ? 3 : 1;
      const pageIndices = Array.from({ length: maxPages }, (_, idx) => idx);
      const pageResults = await Promise.all(pageIndices.map((pageIdx) => fetchPage(kw, pageIdx)));

      const mergedList = [];
      let lastResp = null;
      for (const res of pageResults) {
        lastResp = res;
        if (res.status !== 200 || !res.data || res.data.code !== 0 || res.data.error) {
          continue;
        }
        const pageItems =
          res.data.data && Array.isArray(res.data.data.list) ? res.data.data.list : [];
        if (pageItems.length > 0) {
          mergedList.push(...pageItems);
        }
      }

      if (mergedList.length > 0 && lastResp) {
        return {
          keyword: kw,
          status: 200,
          url: lastResp.url,
          data: { code: 0, data: { list: mergedList } },
          text: "",
        };
      }
      return {
        keyword: kw,
        ...(pageResults[0] || { status: 0, url: location.href, data: null, text: "Empty response" }),
      };
    })
  );

  return outputs;
}

const DISCOVERY_CACHE_KEY = "shopeeAffiliateGqlDiscoveryV1";
const DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// Executed inside the MAIN world of https://affiliate.shopee.vn/offer/product_offer
// to introspect real GraphQL Query/Mutation operations and their argument/return types.
async function runInPageDiscoverAffiliateLinkOperation() {
  const GQL_ENDPOINT = "https://affiliate.shopee.vn/api/v3/gql";
  const DISCOVERY_KEYWORDS = ["link", "custom", "offer", "short", "share"];

  const getCsrfToken = () => {
    const raw = document.cookie || "";
    const m1 = raw.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    if (m1 && m1[1]) return decodeURIComponent(m1[1].trim());
    const m2 = raw.match(/(?:^|;\s*)SPC_CDS=([^;]+)/);
    if (m2 && m2[1]) return decodeURIComponent(m2[1].trim());
    return "";
  };

  const buildHeaders = () => {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "affiliate-program-type": "1",
    };
    const csrf = getCsrfToken();
    if (csrf) headers["x-csrftoken"] = csrf;
    return headers;
  };

  const postGql = async (url, payload) => {
    const resp = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers: buildHeaders(),
      body: JSON.stringify(payload),
    });
    const text = await resp.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { status: resp.status, ok: resp.ok, data, text };
  };

  const extractGqlErr = (data, fallbackText) => {
    if (data && Array.isArray(data.errors) && data.errors.length > 0) {
      return data.errors.map((e) => (e && e.message ? e.message : JSON.stringify(e))).join("; ");
    }
    return String(fallbackText || "").trim().slice(0, 260);
  };

  const formatGqlType = (typeObj) => {
    if (!typeObj || typeof typeObj !== "object") return "";
    if (typeObj.kind === "NON_NULL") {
      const inner = formatGqlType(typeObj.ofType);
      return inner ? `${inner}!` : "";
    }
    if (typeObj.kind === "LIST") {
      const inner = formatGqlType(typeObj.ofType);
      return inner ? `[${inner}]` : "[]";
    }
    return String(typeObj.name || "");
  };

  const unwrapNamedType = (typeObj) => {
    let cur = typeObj;
    let guard = 0;
    while (cur && typeof cur === "object" && !cur.name && cur.ofType && guard < 8) {
      cur = cur.ofType;
      guard += 1;
    }
    return {
      name: cur && cur.name ? String(cur.name) : "",
      kind: cur && cur.kind ? String(cur.kind) : "",
    };
  };

  const isListType = (typeObj) => {
    let cur = typeObj;
    let guard = 0;
    while (cur && typeof cur === "object" && guard < 8) {
      if (cur.kind === "LIST") return true;
      cur = cur.ofType;
      guard += 1;
    }
    return false;
  };

  const scoreOp = (op) => {
    const lower = String(op.name || "").toLowerCase();
    if (lower === "batchgetproductofferlink") return 100;
    if (lower === "batchcreatecustomlink") return 96;
    if (lower === "batchcustomlink") return 94;
    if (lower === "createcustomlink") return 90;
    if (lower === "generateshortlink") return 88;
    if (lower === "getproductofferlink" || lower === "productofferlink") return 86;
    if (lower === "productofferv2") return 82;
    if (lower.includes("batch") && lower.includes("link")) return 80;
    if (lower.includes("custom") && lower.includes("link")) return 76;
    if (lower.includes("short") && lower.includes("link")) return 74;
    if (lower.includes("offer") && lower.includes("link")) return 72;
    if (lower.includes("share") && lower.includes("link")) return 68;
    if (lower.includes("link")) return 60;
    if (lower.includes("productoffer")) return 55;
    if (lower.includes("custom")) return 40;
    if (lower.includes("short")) return 35;
    if (lower.includes("share")) return 30;
    if (lower.includes("offer")) return 25;
    return 10;
  };

  const fullIntrospectionQuery =
    "query { __schema { queryType { fields { name type { name kind ofType { name kind ofType { name } } } args { name type { name kind ofType { name kind ofType { name } } } } } } mutationType { fields { name type { name kind ofType { name kind ofType { name } } } args { name type { name kind ofType { name kind ofType { name } } } } } } } }";
  const basicIntrospectionQuery =
    "query { __schema { queryType { fields { name args { name type { name kind ofType { name kind ofType { name } } } } } } mutationType { fields { name args { name type { name kind ofType { name kind ofType { name } } } } } } } }";

  const discovery = {
    discoveredAt: Date.now(),
    introspectionEnabled: false,
    introspectionError: "",
    matchedFields: [],
    foundFields: [],
    typeDetails: {},
  };

  let schema = null;
  try {
    let res = await postGql(GQL_ENDPOINT, { query: fullIntrospectionQuery });
    schema = res.data && res.data.data && res.data.data.__schema ? res.data.data.__schema : null;
    if (!schema) {
      const firstErr = extractGqlErr(res.data, res.text);
      res = await postGql(GQL_ENDPOINT, { query: basicIntrospectionQuery });
      schema = res.data && res.data.data && res.data.data.__schema ? res.data.data.__schema : null;
      if (!schema) {
        discovery.introspectionError = extractGqlErr(res.data, res.text) || firstErr || `HTTP ${res.status}`;
      }
    }
  } catch (err) {
    discovery.introspectionError = err && err.message ? err.message : String(err);
  }

  if (schema) {
    discovery.introspectionEnabled = true;
    const rawMatched = [];
    const allSchemaNames = [];

    const collectFields = (opType, fields) => {
      if (!Array.isArray(fields)) return;
      for (const field of fields) {
        if (!field || !field.name) continue;
        const nameStr = String(field.name);
        allSchemaNames.push(`${opType}:${nameStr}`);
        const lower = nameStr.toLowerCase();
        if (!DISCOVERY_KEYWORDS.some((kw) => lower.includes(kw))) continue;

        const retNamed = unwrapNamedType(field.type);
        const args = Array.isArray(field.args)
          ? field.args.map((a) => {
              const argNamed = unwrapNamedType(a.type);
              return {
                name: String(a.name || ""),
                type: formatGqlType(a.type),
                namedType: argNamed.name,
                namedKind: argNamed.kind,
                isList: isListType(a.type),
                isRequired: Boolean(a.type && a.type.kind === "NON_NULL"),
              };
            })
          : [];

        rawMatched.push({
          opType,
          name: nameStr,
          returnType: formatGqlType(field.type),
          returnNamedType: retNamed.name,
          returnNamedKind: retNamed.kind,
          args,
        });
      }
    };

    collectFields("mutation", schema.mutationType && schema.mutationType.fields);
    collectFields("query", schema.queryType && schema.queryType.fields);

    rawMatched.sort((a, b) => scoreOp(b) - scoreOp(a));
    discovery.matchedFields = rawMatched;
    discovery.foundFields =
      rawMatched.length > 0
        ? rawMatched.map((f) => `${f.opType}:${f.name}`)
        : allSchemaNames.slice(0, 40);

    // Inspect input & return object types for top candidate operations
    const typesToInspect = [];
    const seenTypes = new Set(["String", "Int", "Int64", "Float", "Boolean", "ID", ""]);
    for (const op of rawMatched.slice(0, 8)) {
      if (op.returnNamedType && !seenTypes.has(op.returnNamedType)) {
        seenTypes.add(op.returnNamedType);
        typesToInspect.push(op.returnNamedType);
      }
      for (const arg of op.args || []) {
        if (arg.namedType && !seenTypes.has(arg.namedType)) {
          seenTypes.add(arg.namedType);
          typesToInspect.push(arg.namedType);
        }
      }
    }

    const inspectBatch = typesToInspect.slice(0, 12);
    if (inspectBatch.length > 0) {
      const aliases = inspectBatch
        .map(
          (tName, idx) =>
            `t${idx}: __type(name: ${JSON.stringify(tName)}) { name kind fields { name type { name kind ofType { name kind ofType { name } } } } inputFields { name type { name kind ofType { name kind ofType { name } } } } }`
        )
        .join(" ");
      try {
        const typeRes = await postGql(GQL_ENDPOINT, { query: `query { ${aliases} }` });
        const typeData = typeRes.data && typeRes.data.data ? typeRes.data.data : null;
        if (typeData && typeof typeData === "object") {
          for (const key of Object.keys(typeData)) {
            const info = typeData[key];
            if (!info || !info.name) continue;
            discovery.typeDetails[info.name] = {
              kind: String(info.kind || ""),
              fields: Array.isArray(info.fields)
                ? info.fields.map((f) => ({
                    name: String(f.name || ""),
                    type: formatGqlType(f.type),
                    namedType: unwrapNamedType(f.type).name,
                    namedKind: unwrapNamedType(f.type).kind,
                    isList: isListType(f.type),
                  }))
                : [],
              inputFields: Array.isArray(info.inputFields)
                ? info.inputFields.map((f) => ({
                    name: String(f.name || ""),
                    type: formatGqlType(f.type),
                    namedType: unwrapNamedType(f.type).name,
                    namedKind: unwrapNamedType(f.type).kind,
                    isList: isListType(f.type),
                    isRequired: Boolean(f.type && f.type.kind === "NON_NULL"),
                  }))
                : [],
            };
          }
        }
      } catch {
        // Non-fatal
      }
    }
  }

  return discovery;
}

async function discoverAffiliateLinkOperation(forceRefresh = false) {
  if (!forceRefresh) {
    try {
      const stored = await chrome.storage.local.get([DISCOVERY_CACHE_KEY]);
      const cached = stored && stored[DISCOVERY_CACHE_KEY];
      if (
        cached &&
        typeof cached === "object" &&
        typeof cached.discoveredAt === "number" &&
        Date.now() - cached.discoveredAt < DISCOVERY_TTL_MS
      ) {
        return cached;
      }
    } catch {
      // Ignore storage read errors
    }
  }

  let discovery = null;
  try {
    discovery = await executeScriptWithWakeRetry(
      runInPageDiscoverAffiliateLinkOperation,
      [],
      (out) => Boolean(out && typeof out === "object")
    );
  } catch (err) {
    discovery = {
      discoveredAt: Date.now(),
      introspectionEnabled: false,
      introspectionError: err && err.message ? err.message : String(err),
      matchedFields: [],
      foundFields: [],
      typeDetails: {},
    };
  }

  if (discovery && typeof discovery === "object") {
    try {
      await chrome.storage.local.set({ [DISCOVERY_CACHE_KEY]: discovery });
    } catch {
      // Ignore storage write errors
    }
  }

  return (
    discovery || {
      discoveredAt: Date.now(),
      introspectionEnabled: false,
      introspectionError: "Empty discovery response",
      matchedFields: [],
      foundFields: [],
      typeDetails: {},
    }
  );
}

// Executed inside the MAIN world of affiliate.shopee.vn to convert product URLs into s.shopee.vn shortlinks
async function runInPageShortLinks(urls, rawSubId, discoveryInput) {
  const GQL_ENDPOINT = "https://affiliate.shopee.vn/api/v3/gql";
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const cleanUrls = Array.isArray(urls) ? urls.map((u) => String(u || "").trim()) : [];
  const subIds = String(rawSubId || "")
    .split(",")
    .map((s) => s.replace(/[^a-zA-Z0-9_-]/g, "").trim())
    .filter(Boolean)
    .slice(0, 5);
  const advParams = {
    subId1: subIds[0] || "",
    subId2: subIds[1] || "",
    subId3: subIds[2] || "",
    subId4: subIds[3] || "",
    subId5: subIds[4] || "",
  };
  const hasSubIds = subIds.length > 0;

  const discovery = discoveryInput && typeof discoveryInput === "object" ? discoveryInput : {};
  const foundFieldsList = Array.isArray(discovery.foundFields) ? discovery.foundFields : [];

  const getCsrfToken = () => {
    const raw = document.cookie || "";
    const m1 = raw.match(/(?:^|;\s*)csrftoken=([^;]+)/);
    if (m1 && m1[1]) return decodeURIComponent(m1[1].trim());
    const m2 = raw.match(/(?:^|;\s*)SPC_CDS=([^;]+)/);
    if (m2 && m2[1]) return decodeURIComponent(m2[1].trim());
    return "";
  };

  const buildHeaders = () => {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "affiliate-program-type": "1",
    };
    const csrf = getCsrfToken();
    if (csrf) headers["x-csrftoken"] = csrf;
    return headers;
  };

  const postGql = async (url, payload) => {
    const resp = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers: buildHeaders(),
      body: JSON.stringify(payload),
    });
    const text = await resp.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    return { status: resp.status, ok: resp.ok, data, text };
  };

  const extractGqlErr = (data, fallbackText) => {
    if (data && Array.isArray(data.errors) && data.errors.length > 0) {
      return data.errors.map((e) => (e && e.message ? e.message : JSON.stringify(e))).join("; ");
    }
    return String(fallbackText || "").trim().slice(0, 260);
  };

  const parseShopItemIds = (urlStr) => {
    const raw = String(urlStr || "").trim();
    if (!raw) return null;
    const m1 = raw.match(/\/product\/(\d+)\/(\d+)/);
    if (m1) {
      const shopId = Number.parseInt(m1[1], 10);
      const itemId = Number.parseInt(m1[2], 10);
      if (Number.isSafeInteger(shopId) && Number.isSafeInteger(itemId) && shopId > 0 && itemId > 0) {
        return { shopId, itemId, shopIdStr: m1[1], itemIdStr: m1[2] };
      }
    }
    const m2 = raw.match(/-i\.(\d+)\.(\d+)/);
    if (m2) {
      const shopId = Number.parseInt(m2[1], 10);
      const itemId = Number.parseInt(m2[2], 10);
      if (Number.isSafeInteger(shopId) && Number.isSafeInteger(itemId) && shopId > 0 && itemId > 0) {
        return { shopId, itemId, shopIdStr: m2[1], itemIdStr: m2[2] };
      }
    }
    const mShop = raw.match(/[?&](?:shopId|shopid|shop_id)=(\d+)/i);
    const mItem = raw.match(/[?&](?:itemId|itemid|item_id)=(\d+)/i);
    if (mShop && mItem) {
      const shopId = Number.parseInt(mShop[1], 10);
      const itemId = Number.parseInt(mItem[1], 10);
      if (Number.isSafeInteger(shopId) && Number.isSafeInteger(itemId) && shopId > 0 && itemId > 0) {
        return { shopId, itemId, shopIdStr: mShop[1], itemIdStr: mItem[1] };
      }
    }
    return null;
  };

  const extractAllShortLinks = (obj, outSet = new Set(), depth = 0) => {
    if (depth > 8 || obj === null || obj === undefined) return outSet;
    const re = /https?:\/\/s\.shopee\.vn\/[A-Za-z0-9_-]+/g;
    if (typeof obj === "string") {
      const matches = obj.match(re);
      if (matches) {
        for (const m of matches) outSet.add(m);
      }
      return outSet;
    }
    if (Array.isArray(obj)) {
      for (const el of obj) extractAllShortLinks(el, outSet, depth + 1);
      return outSet;
    }
    if (typeof obj === "object") {
      const priorityKeys = ["shortLink", "productOfferLink", "offerLink", "shareLink", "short_link", "link", "url"];
      for (const k of priorityKeys) {
        if (k in obj) extractAllShortLinks(obj[k], outSet, depth + 1);
      }
      for (const k of Object.keys(obj)) {
        if (!priorityKeys.includes(k)) extractAllShortLinks(obj[k], outSet, depth + 1);
      }
    }
    return outSet;
  };

  const extractFirstShortLink = (obj, fallbackText = "") => {
    const found = Array.from(extractAllShortLinks(obj));
    if (found.length > 0) return found[0];
    if (fallbackText) {
      const matches = String(fallbackText).match(/https?:\/\/s\.shopee\.vn\/[A-Za-z0-9_-]+/g);
      if (matches && matches.length > 0) return matches[0];
    }
    return "";
  };

  const adaptProductOfferLinksConfig = (cfg, errors) => {
    if (!Array.isArray(errors) || errors.length === 0) return false;
    let changed = false;

    for (const errObj of errors) {
      const msg = String((errObj && errObj.message) || errObj || "");
      if (!msg) continue;

      const unknownArg = msg.match(/Unknown argument "([^"]+)" on field "[^"]*productOfferLinks"/i);
      if (unknownArg) {
        const badArg = unknownArg[1];
        const suggestion = msg.match(/Did you mean "([^"]+)"/i);
        if (badArg === cfg.sourceCallerArg) {
          if (suggestion && suggestion[1] && suggestion[1] !== cfg.paramsArg) {
            cfg.sourceCallerArg = suggestion[1];
          } else {
            cfg.useSourceCaller = false;
          }
          changed = true;
        } else if (badArg === cfg.paramsArg) {
          if (suggestion && suggestion[1]) {
            cfg.paramsArg = suggestion[1];
            changed = true;
          }
        }
      }

      if (/Unknown type "SourceCaller"/i.test(msg) && cfg.useSourceCaller) {
        cfg.useSourceCaller = false;
        changed = true;
      }

      const reqArg = msg.match(/Field "productOfferLinks" argument "([^"]+)" of type "([^"]+)" is required/i);
      if (reqArg) {
        const reqName = reqArg[1];
        const reqType = reqArg[2];
        if (/param|list|item/i.test(reqName) || reqType.includes("ProductOfferLinkParam")) {
          if (cfg.paramsArg !== reqName || cfg.paramsType !== reqType) {
            cfg.paramsArg = reqName;
            cfg.paramsType = reqType;
            changed = true;
          }
        } else if (/source/i.test(reqName)) {
          cfg.useSourceCaller = true;
          cfg.sourceCallerArg = reqName;
          cfg.sourceCallerType = reqType;
          if (!cfg.sourceCallerValue) {
            cfg.sourceCallerValue = /int/i.test(reqType) ? 1 : "PRODUCT_OFFER_CALLER";
          }
          changed = true;
        }
      }

      if (
        /does not exist in "SourceCaller" enum/i.test(msg) ||
        /Value ".*" does not exist in/i.test(msg) ||
        /Variable "\$sourceCaller" got invalid value/i.test(msg)
      ) {
        const tried = Array.isArray(cfg.triedSourceCallers) ? cfg.triedSourceCallers : [];
        if (cfg.sourceCallerValue && !tried.includes(cfg.sourceCallerValue)) {
          tried.push(cfg.sourceCallerValue);
        }
        cfg.triedSourceCallers = tried;

        const enumSug = msg.match(/Did you mean the enum value "([^"]+)"/i) || msg.match(/Did you mean "([^"]+)"/i);
        const candidates = [];
        if (enumSug && enumSug[1]) candidates.push(enumSug[1]);
        candidates.push("PRODUCT_OFFER_CALLER", "CUSTOM_LINK_CALLER", "OFFER_LIST_CALLER");

        const nextCaller = candidates.find((c) => c && !tried.includes(c));
        if (nextCaller) {
          cfg.sourceCallerValue = nextCaller;
          changed = true;
        }
      }

      const badSel = msg.match(/Cannot query field "([^"]+)" on type "[^"]+"/i);
      if (badSel) {
        const badField = badSel[1];
        const idx = cfg.selectionFields.indexOf(badField);
        if (idx !== -1) {
          cfg.selectionFields.splice(idx, 1);
          changed = true;
        }
        const selSug = msg.match(/Did you mean "([^"]+)"/i);
        if (selSug && selSug[1] && !cfg.selectionFields.includes(selSug[1])) {
          cfg.selectionFields.push(selSug[1]);
          changed = true;
        }
      }

      const badInputField = msg.match(/Field "([^"]+)" is not defined by type "ProductOfferLinkParam"/i);
      if (badInputField) {
        const badKey = badInputField[1];
        const sug = msg.match(/Did you mean "([^"]+)"/i);
        if (badKey === cfg.advKey) {
          if (sug && sug[1]) {
            cfg.advKey = sug[1];
          } else {
            cfg.includeAdvParams = false;
          }
          changed = true;
        } else if (badKey === cfg.shopIdKey) {
          if (sug && sug[1]) {
            cfg.shopIdKey = sug[1];
          } else {
            cfg.includeShopId = false;
          }
          changed = true;
        } else if (badKey === cfg.itemIdKey && sug && sug[1]) {
          cfg.itemIdKey = sug[1];
          changed = true;
        }
      }

      if (
        /Int cannot represent/i.test(msg) ||
        /String cannot represent/i.test(msg) ||
        /Item cannot represent/i.test(msg) ||
        /got invalid value.*expected type "(?:Item|Int|String)"/i.test(msg)
      ) {
        const wantsString = /String cannot represent|expected type "String"/i.test(msg);
        const wantsInt = /Int cannot represent|expected type "Int"/i.test(msg);
        const nextAsString = wantsString ? true : wantsInt ? false : !cfg.idAsString;
        if (cfg.idAsString !== nextAsString) {
          cfg.idAsString = nextAsString;
          changed = true;
        }
      }
    }

    return changed;
  };

  const results = cleanUrls.map((u, idx) => ({
    index: idx,
    original_url: u,
    short_link: "",
    error: "",
  }));

  const appendErr = (targetIdx, msg) => {
    if (!msg || results[targetIdx].short_link) return;
    if (!results[targetIdx].error) {
      results[targetIdx].error = msg;
    } else if (!results[targetIdx].error.includes(msg)) {
      results[targetIdx].error = `${results[targetIdx].error} | ${msg}`;
    }
  };

  const applyGqlData = (fieldData, rawText, targetContexts, opLabel) => {
    let filled = 0;
    let arr = null;
    if (Array.isArray(fieldData)) {
      arr = fieldData;
    } else if (fieldData && typeof fieldData === "object") {
      for (const k of ["nodes", "list", "items", "links", "data", "results"]) {
        if (Array.isArray(fieldData[k])) {
          arr = fieldData[k];
          break;
        }
      }
    }

    if (arr && arr.length > 0) {
      for (let i = 0; i < targetContexts.length; i++) {
        const ctx = targetContexts[i];
        if (results[ctx.index].short_link) continue;
        let matchedEntry = null;
        if (ctx.ids) {
          matchedEntry = arr.find(
            (e) =>
              e &&
              typeof e === "object" &&
              (String(e.itemId || e.item_id || "") === ctx.ids.itemIdStr ||
                String(e.originalLink || e.originUrl || "") === ctx.url)
          );
        }
        if (!matchedEntry && i < arr.length) {
          matchedEntry = arr[i];
        }
        let sl = "";
        if (matchedEntry && typeof matchedEntry === "object") {
          const directShort = typeof matchedEntry.shortLink === "string" ? matchedEntry.shortLink.trim() : "";
          const directOffer = typeof matchedEntry.productOfferLink === "string" ? matchedEntry.productOfferLink.trim() : "";
          if (directShort.includes("s.shopee.vn/")) {
            sl = directShort;
          } else if (directOffer.includes("s.shopee.vn/")) {
            sl = directOffer;
          }
        }
        if (!sl) {
          sl = extractFirstShortLink(matchedEntry);
        }
        if (sl && sl.includes("s.shopee.vn/")) {
          results[ctx.index].short_link = sl;
          results[ctx.index].error = "";
          filled += 1;
        } else if (
          matchedEntry &&
          typeof matchedEntry === "object" &&
          matchedEntry.failCode &&
          Number(matchedEntry.failCode) !== 0
        ) {
          results[ctx.index].error = `${opLabel} failCode=${matchedEntry.failCode}`;
        }
      }
      return filled;
    }

    if (targetContexts.length === 1) {
      const ctx = targetContexts[0];
      const sl = extractFirstShortLink(fieldData, rawText);
      if (sl && sl.includes("s.shopee.vn/")) {
        results[ctx.index].short_link = sl;
        results[ctx.index].error = "";
        filled += 1;
      }
    }
    return filled;
  };

  const offerLinksCfg = {
    paramsArg: "productOfferLinkParams",
    paramsType: "[ProductOfferLinkParam!]!",
    useSourceCaller: true,
    sourceCallerArg: "sourceCaller",
    sourceCallerType: "SourceCaller!",
    sourceCallerValue: "PRODUCT_OFFER_CALLER",
    triedSourceCallers: [],
    itemIdKey: "itemId",
    shopIdKey: "shopId",
    includeShopId: true,
    includeAdvParams: hasSubIds,
    advKey: "subIds",
    idAsString: false,
    selectionFields: ["itemId", "shopId", "productOfferLink", "shortLink", "failCode"],
  };

  const buildProductOfferLinksPayload = (contexts) => {
    const paramsArr = contexts.map((ctx) => {
      const entry = {};
      entry[offerLinksCfg.itemIdKey] = offerLinksCfg.idAsString ? ctx.ids.itemIdStr : Number(ctx.ids.itemId);
      if (offerLinksCfg.includeShopId) {
        entry[offerLinksCfg.shopIdKey] = offerLinksCfg.idAsString ? ctx.ids.shopIdStr : Number(ctx.ids.shopId);
      }
      if (offerLinksCfg.includeAdvParams && hasSubIds) {
        entry[offerLinksCfg.advKey] =
          offerLinksCfg.advKey.toLowerCase().includes("subid") ? subIds : { ...advParams };
      }
      return entry;
    });

    const varDefs = [`$${offerLinksCfg.paramsArg}: ${offerLinksCfg.paramsType}`];
    const argPasses = [`${offerLinksCfg.paramsArg}: $${offerLinksCfg.paramsArg}`];
    const variables = { [offerLinksCfg.paramsArg]: paramsArr };

    if (offerLinksCfg.useSourceCaller) {
      varDefs.push(`$${offerLinksCfg.sourceCallerArg}: ${offerLinksCfg.sourceCallerType}`);
      argPasses.push(`${offerLinksCfg.sourceCallerArg}: $${offerLinksCfg.sourceCallerArg}`);
      variables[offerLinksCfg.sourceCallerArg] = offerLinksCfg.sourceCallerValue || "PRODUCT_OFFER_CALLER";
    }

    const sel =
      offerLinksCfg.selectionFields.length > 0
        ? offerLinksCfg.selectionFields.join(" ")
        : "productOfferLink shortLink";

    const query = `query productOfferLinks(${varDefs.join(", ")}) { productOfferLinks(${argPasses.join(", ")}) { ${sel} } }`;
    return {
      operationName: "productOfferLinks",
      query,
      variables,
    };
  };

  const batchSize = 10;

  async function processChunk(indices) {
    const chunkContexts = indices.map((idx) => ({
      index: idx,
      url: cleanUrls[idx],
      ids: parseShopItemIds(cleanUrls[idx]),
    }));

    // =========================================================================
    // 1. PRIMARY: query.productOfferLinks (direct s.shopee.vn by itemId & shopId)
    //    with automatic Apollo "Did you mean ..." & SourceCaller enum self-healing
    // =========================================================================
    const idContexts = chunkContexts.filter((c) => !results[c.index].short_link && c.ids);
    if (idContexts.length > 0) {
      for (let healAttempt = 0; healAttempt < 7; healAttempt++) {
        const stillRem = idContexts.filter((c) => !results[c.index].short_link);
        if (stillRem.length === 0) break;

        const payload = buildProductOfferLinksPayload(stillRem);
        try {
          const res = await postGql(`${GQL_ENDPOINT}?q=productOfferLinks`, payload);
          const fieldData = res.data && res.data.data ? res.data.data.productOfferLinks : null;
          const filled = applyGqlData(fieldData, res.text, stillRem, "productOfferLinks");
          if (filled > 0) break;

          if (res.data && Array.isArray(res.data.errors) && res.data.errors.length > 0) {
            const adapted = adaptProductOfferLinksConfig(offerLinksCfg, res.data.errors);
            if (adapted) {
              continue;
            }
            const errMsg = extractGqlErr(res.data, res.text);
            if (healAttempt === 0 && /param|type|invalid|item/i.test(errMsg)) {
              offerLinksCfg.idAsString = !offerLinksCfg.idAsString;
              continue;
            }
            const fullErr = `productOfferLinks HTTP ${res.status}: ${errMsg}`;
            console.warn("[ShopeeBridge]", fullErr);
            for (const ctx of stillRem) appendErr(ctx.index, fullErr);
            break;
          }

          if (!res.ok) {
            const errMsg = `productOfferLinks HTTP ${res.status}: ${extractGqlErr(res.data, res.text)}`;
            console.warn("[ShopeeBridge]", errMsg);
            for (const ctx of stillRem) appendErr(ctx.index, errMsg);
            break;
          }
          break;
        } catch (err) {
          const exMsg = `productOfferLinks exception: ${err && err.message ? err.message : String(err)}`;
          console.warn("[ShopeeBridge]", exMsg);
          for (const ctx of stillRem) appendErr(ctx.index, exMsg);
          break;
        }
      }
    }

    // =========================================================================
    // 2. FALLBACK: query.batchCustomLink (HTTP 200 confirmed)
    //    Clean product URL + universal-link + clean advancedLinkParams variants
    // =========================================================================
    const remForCustom = chunkContexts.filter((c) => !results[c.index].short_link && c.url);
    if (remForCustom.length > 0) {
      const batchCustomQuery =
        "query batchCustomLink($linkParams: [CustomLinkParam!]!) { batchCustomLink(linkParams: $linkParams) { shortLink longLink failCode } }";

      const makeCleanUrl = (ctx) =>
        ctx.ids ? `https://shopee.vn/product/${ctx.ids.shopIdStr}/${ctx.ids.itemIdStr}` : ctx.url;
      const makeUniversalUrl = (ctx) =>
        ctx.ids ? `https://shopee.vn/universal-link/product/${ctx.ids.shopIdStr}/${ctx.ids.itemIdStr}` : ctx.url;

      const customVariants = [
        {
          label: "batchCustomLink(clean)",
          buildParams: (ctxs) =>
            ctxs.map((c) => {
              const p = { originalLink: makeCleanUrl(c) };
              if (hasSubIds) p.advancedLinkParams = { ...advParams };
              return p;
            }),
        },
        {
          label: "batchCustomLink(universal)",
          buildParams: (ctxs) =>
            ctxs.map((c) => {
              const p = { originalLink: makeUniversalUrl(c) };
              if (hasSubIds) p.advancedLinkParams = { ...advParams };
              return p;
            }),
        },
        {
          label: "batchCustomLink(clean+adv)",
          buildParams: (ctxs) =>
            ctxs.map((c) => ({
              originalLink: makeCleanUrl(c),
              advancedLinkParams: { ...advParams },
            })),
        },
      ];

      for (const variant of customVariants) {
        const stillRem = remForCustom.filter((c) => !results[c.index].short_link);
        if (stillRem.length === 0) break;

        try {
          const res = await postGql(`${GQL_ENDPOINT}?q=batchCustomLink`, {
            operationName: "batchCustomLink",
            query: batchCustomQuery,
            variables: { linkParams: variant.buildParams(stillRem) },
          });
          const fieldData = res.data && res.data.data ? res.data.data.batchCustomLink : null;
          const filled = applyGqlData(fieldData, res.text, stillRem, variant.label);
          if (filled > 0) break;

          if (!res.ok || (res.data && res.data.errors)) {
            const errMsg = `${variant.label} HTTP ${res.status}: ${extractGqlErr(res.data, res.text)}`;
            console.warn("[ShopeeBridge]", errMsg);
            for (const ctx of stillRem) appendErr(ctx.index, errMsg);
          }
        } catch (err) {
          const exMsg = `${variant.label} exception: ${err && err.message ? err.message : String(err)}`;
          console.warn("[ShopeeBridge]", exMsg);
          for (const ctx of stillRem) appendErr(ctx.index, exMsg);
        }
      }
    }
  }

  for (let start = 0; start < cleanUrls.length; start += batchSize) {
    if (start > 0) await delay(50);
    const indices = [];
    for (let j = start; j < Math.min(cleanUrls.length, start + batchSize); j++) {
      if (cleanUrls[j]) indices.push(j);
    }
    if (indices.length) {
      await processChunk(indices);
    }
  }

  // Automatic 1x retry for any failed URLs
  const failedIndices = [];
  for (let i = 0; i < cleanUrls.length; i++) {
    if (cleanUrls[i] && !results[i].short_link) failedIndices.push(i);
  }
  if (failedIndices.length > 0) {
    await delay(150);
    for (let start = 0; start < failedIndices.length; start += batchSize) {
      if (start > 0) await delay(50);
      await processChunk(failedIndices.slice(start, start + batchSize));
    }
  }

  if (foundFieldsList.length > 0) {
    const fieldsSuffix = `found_fields: [${foundFieldsList.slice(0, 30).join(", ")}]`;
    for (let i = 0; i < results.length; i++) {
      if (results[i].original_url && !results[i].short_link) {
        results[i].error = results[i].error
          ? `${results[i].error} | ${fieldsSuffix}`
          : fieldsSuffix;
      }
    }
  }

  return results;
}

async function executeScriptWithWakeRetry(func, args, validator = Array.isArray) {
  let tab = await ensureAwakeShopeeTab(false);
  if (!tab || !tab.id) {
    throw new Error(
      "Không tìm thấy hoặc không thể mở tab https://affiliate.shopee.vn/offer/product_offer trên Chrome."
    );
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const injected = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        args,
        func,
      });
      const out = injected && injected[0] ? injected[0].result : null;
      if (validator(out)) {
        return out;
      }
    } catch (err) {
      if (attempt === 1) throw err;
    }

    // Tab may be asleep/frozen by Chrome -> wake/reload tab and retry once
    tab = await ensureAwakeShopeeTab(true);
    if (!tab || !tab.id) {
      throw new Error("Tab Shopee Affiliate không phản hồi sau khi đánh thức.");
    }
  }
  return null;
}

async function handleTask(task) {
  const taskId = task.task_id;
  const command = String(task.command || "search");

  try {
    if (command === "generate_shortlinks") {
      const urls = Array.isArray(task.urls) ? task.urls : [];
      const subId = String(task.sub_id || "").trim();
      const discovery = await discoverAffiliateLinkOperation(false);
      const links = await executeScriptWithWakeRetry(runInPageShortLinks, [urls, subId, discovery]);
      if (!Array.isArray(links)) {
        await postBridgeResult(taskId, null, "Không nhận được danh sách link rút gọn từ tab Shopee Affiliate.");
        return;
      }
      await postBridgeResult(taskId, links, null);
      return;
    }

    const keywords = Array.isArray(task.keywords) ? task.keywords : [];
    const limit = Number(task.limit) || 50;

    const results = await executeScriptWithWakeRetry(runInPageSearch, [keywords, limit]);
    if (!Array.isArray(results)) {
      await postBridgeResult(
        taskId,
        null,
        "Không nhận được dữ liệu tìm kiếm từ tab Shopee Affiliate. Hãy thử tải lại (F5) tab Shopee Affiliate."
      );
      return;
    }

    await postBridgeResult(taskId, results, null);
  } catch (err) {
    await postBridgeResult(taskId, null, `Lỗi thực thi trên tab Shopee Affiliate: ${err.message || err}`);
  }
}

async function startPollingLoop() {
  if (isPolling) return;
  isPolling = true;

  try {
    await loadBridgeConfig();
    while (true) {
      let timerId = null;
      try {
        pollAbortController = new AbortController();
        timerId = setTimeout(() => {
          try {
            pollAbortController.abort();
          } catch {
            // ignore
          }
        }, POLL_CLIENT_TIMEOUT_MS);

        const pollUrl = `${currentConfig.serverUrl}/api/bridge/poll?wait=${POLL_WAIT_SECONDS}`;
        const resp = await fetch(pollUrl, {
          method: "GET",
          cache: "no-store",
          headers: buildBridgeHeaders(),
          signal: pollAbortController.signal,
        });
        clearTimeout(timerId);
        if (!resp.ok) {
          await sleep(200);
          continue;
        }
        const payload = await resp.json().catch(() => ({}));
        if (payload && payload.task && payload.task.task_id) {
          await handleTask(payload.task);
        }
        // Immediately re-poll with 0ms delay for instant (< 50ms) next-task wakeup
      } catch (err) {
        if (timerId) clearTimeout(timerId);
        if (err && err.name === "AbortError") {
          await sleep(50);
          continue;
        }
        await sleep(200);
      }
    }
  } finally {
    isPolling = false;
  }
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  let changed = false;
  if (changes.serverUrl) {
    currentConfig.serverUrl = normalizeServerUrl(changes.serverUrl.newValue);
    changed = true;
  }
  if (changes.bridgeSecret) {
    currentConfig.bridgeSecret = String(changes.bridgeSecret.newValue || "").trim();
    changed = true;
  }
  if (changes.bridgeToken) {
    currentConfig.bridgeToken = normalizeBridgeToken(changes.bridgeToken.newValue);
    changed = true;
  }
  if (changed) {
    abortActivePolls();
    startPollingLoop();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message && message.type === "KEEP_ALIVE") {
    startPollingLoop();
    sendResponse({ ok: true, polling: isPolling });
    return;
  }
  if (message && message.type === "RECONNECT_BRIDGE") {
    loadBridgeConfig().then(() => {
      abortActivePolls();
      startPollingLoop();
      sendResponse({ ok: true, serverUrl: currentConfig.serverUrl });
    });
    return true;
  }
  if (message && message.type === "DISCOVER_AFFILIATE_GQL") {
    discoverAffiliateLinkOperation(Boolean(message.forceRefresh))
      .then((discovery) => sendResponse({ ok: true, discovery }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }
});

chrome.runtime.onInstalled.addListener(() => {
  startPollingLoop();
});

chrome.runtime.onStartup.addListener(() => {
  startPollingLoop();
});

startPollingLoop();
