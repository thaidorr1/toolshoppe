// Keep the MV3 Service Worker awake while a Shopee Affiliate tab is open
// and handle short-link generation requests directly inside affiliate.shopee.vn

const DISCOVERY_CACHE_KEY = "shopeeAffiliateGqlDiscoveryV1";
const DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DISCOVERY_KEYWORDS = ["link", "custom", "offer", "short", "share"];
const GQL_ENDPOINT = "https://affiliate.shopee.vn/api/v3/gql";

function pingServiceWorker() {
  try {
    chrome.runtime.sendMessage({ type: "KEEP_ALIVE" }, () => {
      void chrome.runtime.lastError;
    });
  } catch {
    // Extension context invalidated on reload
  }
}

function getShopeeCsrfToken() {
  const raw = document.cookie || "";
  const matchCsrf = raw.match(/(?:^|;\s*)csrftoken=([^;]+)/);
  if (matchCsrf && matchCsrf[1]) return decodeURIComponent(matchCsrf[1].trim());
  const matchSpcCds = raw.match(/(?:^|;\s*)SPC_CDS=([^;]+)/);
  if (matchSpcCds && matchSpcCds[1]) return decodeURIComponent(matchSpcCds[1].trim());
  return "";
}

function buildShopeeHeaders() {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "affiliate-program-type": "1",
  };
  const csrf = getShopeeCsrfToken();
  if (csrf) {
    headers["x-csrftoken"] = csrf;
  }
  return headers;
}

function parseSubIdsList(rawSubId) {
  if (Array.isArray(rawSubId)) {
    return rawSubId
      .map((s) => String(s || "").replace(/[^a-zA-Z0-9_-]/g, "").trim())
      .filter(Boolean)
      .slice(0, 5);
  }
  return String(rawSubId || "")
    .split(",")
    .map((s) => s.replace(/[^a-zA-Z0-9_-]/g, "").trim())
    .filter(Boolean)
    .slice(0, 5);
}

function buildAdvancedLinkParams(subIds) {
  return {
    subId1: subIds[0] || "",
    subId2: subIds[1] || "",
    subId3: subIds[2] || "",
    subId4: subIds[3] || "",
    subId5: subIds[4] || "",
  };
}

function parseShopItemIds(urlStr) {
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
}

function formatGqlType(typeObj) {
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
}

function unwrapGqlNamedType(typeObj) {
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
}

function isGqlListType(typeObj) {
  let cur = typeObj;
  let guard = 0;
  while (cur && typeof cur === "object" && guard < 8) {
    if (cur.kind === "LIST") return true;
    cur = cur.ofType;
    guard += 1;
  }
  return false;
}

function extractGqlErrorMessage(data, fallbackText) {
  if (data && Array.isArray(data.errors) && data.errors.length > 0) {
    return data.errors
      .map((e) => (e && e.message ? e.message : JSON.stringify(e)))
      .join("; ");
  }
  return String(fallbackText || "").trim().slice(0, 260);
}

function scoreDiscoveredOperation(op) {
  const lower = String(op.name || "").toLowerCase();
  if (lower === "productofferlinks") return 100;
  if (lower === "batchcustomlink") return 95;
  if (lower === "batchgetproductofferlink") return 92;
  if (lower === "batchcreatecustomlink") return 90;
  if (lower === "createcustomlink") return 88;
  if (lower === "productofferv2") return 82;
  if (lower.includes("offer") && lower.includes("link")) return 78;
  if (lower.includes("custom") && lower.includes("link")) return 75;
  if (lower.includes("link")) return 60;
  return 20;
}

async function postShopeeGql(url, payload) {
  const resp = await fetch(url, {
    method: "POST",
    credentials: "include",
    headers: buildShopeeHeaders(),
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
}

async function discoverAffiliateLinkOperation(forceRefresh = false) {
  if (!forceRefresh && typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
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

  const fullIntrospectionQuery =
    "query { __schema { queryType { fields { name type { name kind ofType { name kind ofType { name } } } args { name type { name kind ofType { name kind ofType { name } } } } } } mutationType { fields { name type { name kind ofType { name kind ofType { name } } } args { name type { name kind ofType { name kind ofType { name } } } } } } } }";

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
    const res = await postShopeeGql(GQL_ENDPOINT, { query: fullIntrospectionQuery });
    schema = res.data && res.data.data && res.data.data.__schema ? res.data.data.__schema : null;
    if (!schema) {
      discovery.introspectionError = extractGqlErrorMessage(res.data, res.text) || `HTTP ${res.status}`;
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

        const retNamed = unwrapGqlNamedType(field.type);
        const args = Array.isArray(field.args)
          ? field.args.map((a) => {
              const argNamed = unwrapGqlNamedType(a.type);
              return {
                name: String(a.name || ""),
                type: formatGqlType(a.type),
                namedType: argNamed.name,
                namedKind: argNamed.kind,
                isList: isGqlListType(a.type),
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

    rawMatched.sort((a, b) => scoreDiscoveredOperation(b) - scoreDiscoveredOperation(a));
    discovery.matchedFields = rawMatched;
    discovery.foundFields =
      rawMatched.length > 0
        ? rawMatched.map((f) => `${f.opType}:${f.name}`)
        : allSchemaNames.slice(0, 40);
  }

  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    try {
      await chrome.storage.local.set({ [DISCOVERY_CACHE_KEY]: discovery });
    } catch {
      // Ignore storage write errors
    }
  }

  return discovery;
}

function extractAllShortLinks(obj, outSet = new Set(), depth = 0) {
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
}

function extractFirstShortLink(obj, fallbackText = "") {
  const found = Array.from(extractAllShortLinks(obj));
  if (found.length > 0) return found[0];
  if (fallbackText) {
    const matches = String(fallbackText).match(/https?:\/\/s\.shopee\.vn\/[A-Za-z0-9_-]+/g);
    if (matches && matches.length > 0) return matches[0];
  }
  return "";
}

function applyGqlDataToResults(fieldData, rawText, targetContexts, results, opLabel) {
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
}

// Parse Apollo "Did you mean ..." / validation hints to self-heal query.productOfferLinks
function adaptProductOfferLinksConfig(cfg, errors) {
  if (!Array.isArray(errors) || errors.length === 0) return false;
  let changed = false;

  for (const errObj of errors) {
    const msg = String((errObj && errObj.message) || errObj || "");
    if (!msg) continue;

    // 1. Unknown argument on productOfferLinks (e.g. productOfferLinkParams or sourceCaller)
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

    // 2. Unknown type "SourceCaller" -> drop sourceCaller
    if (/Unknown type "SourceCaller"/i.test(msg) && cfg.useSourceCaller) {
      cfg.useSourceCaller = false;
      changed = true;
    }

    // 3. Required argument missing on productOfferLinks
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

    // 4. Invalid enum value for sourceCaller -> adopt Apollo suggestion or cycle known callers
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

    // 5. Cannot query field "X" on return type -> remove X and add "Did you mean" suggestion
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

    // 6. Input field not defined on ProductOfferLinkParam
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

    // 7. ID scalar type mismatch (String / Item vs Int)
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
}

async function generateShortLinksViaShopee(urls, rawSubId) {
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const cleanUrls = Array.isArray(urls) ? urls.map((u) => String(u || "").trim()) : [];
  const subIds = parseSubIdsList(rawSubId);
  const advParams = buildAdvancedLinkParams(subIds);
  const hasSubIds = subIds.length > 0;

  const discovery = await discoverAffiliateLinkOperation(false);
  const foundFieldsList = Array.isArray(discovery.foundFields) ? discovery.foundFields : [];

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

  // Self-healing config for query.productOfferLinks (persists across chunks in this run)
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
    idAsString: false, // Start with Number(itemId) & Number(shopId); auto-switches to String if Item scalar rejects numbers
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
          const res = await postShopeeGql(`${GQL_ENDPOINT}?q=productOfferLinks`, payload);
          const fieldData = res.data && res.data.data ? res.data.data.productOfferLinks : null;
          const filled = applyGqlDataToResults(fieldData, res.text, stillRem, results, "productOfferLinks");
          if (filled > 0) break;

          if (res.data && Array.isArray(res.data.errors) && res.data.errors.length > 0) {
            const adapted = adaptProductOfferLinksConfig(offerLinksCfg, res.data.errors);
            if (adapted) {
              continue;
            }
            // If error is about parameter/type without explicit hint, try toggling idAsString once
            const errMsg = extractGqlErrorMessage(res.data, res.text);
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
            const errMsg = `productOfferLinks HTTP ${res.status}: ${extractGqlErrorMessage(res.data, res.text)}`;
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
        // Variant A: clean URL + omit advancedLinkParams when no subIds (fixes offer service error parameter)
        {
          label: "batchCustomLink(clean)",
          buildParams: (ctxs) =>
            ctxs.map((c) => {
              const p = { originalLink: makeCleanUrl(c) };
              if (hasSubIds) p.advancedLinkParams = { ...advParams };
              return p;
            }),
        },
        // Variant B: universal-link URL + omit advancedLinkParams when empty
        {
          label: "batchCustomLink(universal)",
          buildParams: (ctxs) =>
            ctxs.map((c) => {
              const p = { originalLink: makeUniversalUrl(c) };
              if (hasSubIds) p.advancedLinkParams = { ...advParams };
              return p;
            }),
        },
        // Variant C: clean URL + explicit 5-key advancedLinkParams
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
          const res = await postShopeeGql(`${GQL_ENDPOINT}?q=batchCustomLink`, {
            operationName: "batchCustomLink",
            query: batchCustomQuery,
            variables: { linkParams: variant.buildParams(stillRem) },
          });
          const fieldData = res.data && res.data.data ? res.data.data.batchCustomLink : null;
          const filled = applyGqlDataToResults(fieldData, res.text, stillRem, results, variant.label);
          if (filled > 0) break;

          if (!res.ok || (res.data && res.data.errors)) {
            const errMsg = `${variant.label} HTTP ${res.status}: ${extractGqlErrorMessage(res.data, res.text)}`;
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

  // Pass 1: batches of 10 with 50ms pacing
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

  // Pass 2: 1 automatic retry for any failed URLs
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

  // Attach discovered schema field names (if available) to any unresolved row errors for Column K diagnostics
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

async function searchShopeeKeywordsParallel(keywords, limit = 50) {
  const pageLimit = Math.min(50, Math.max(50, Number(limit) || 50));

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

  const kwList = Array.isArray(keywords) ? keywords : [];
  return Promise.all(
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
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message) return;
  if (message.type === "DISCOVER_AFFILIATE_GQL") {
    discoverAffiliateLinkOperation(Boolean(message.forceRefresh))
      .then((discovery) => sendResponse({ ok: true, discovery }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }
  if (message.type === "SEARCH_KEYWORDS") {
    searchShopeeKeywordsParallel(message.keywords || [], message.limit || 50)
      .then((results) => sendResponse({ ok: true, results }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }
  if (message.type === "GENERATE_SHORTLINKS") {
    generateShortLinksViaShopee(message.urls || [], message.sub_id || "")
      .then((links) => sendResponse({ ok: true, links }))
      .catch((err) => sendResponse({ ok: false, error: String(err && err.message ? err.message : err) }));
    return true;
  }
});

pingServiceWorker();
setInterval(pingServiceWorker, 2000);
