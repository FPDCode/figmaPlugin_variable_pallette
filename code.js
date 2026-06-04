figma.showUI(__html__, { width: 730, height: 1160, themeColors: true });

const FONT = { family: "Inter", style: "Regular" };
const FONT_BOLD = { family: "Inter", style: "Bold" };

function rgbToHex({ r, g, b, a }) {
  const to = (v) => Math.round(v * 255).toString(16).padStart(2, "0");
  const hex = "#" + to(r) + to(g) + to(b);
  return a !== undefined && a < 1 ? hex + to(a) : hex;
}

async function resolveAlias(value, modeId, modeName, seen) {
  if (!seen) seen = new Set();
  if (!value || typeof value !== "object") return null;
  if (value.type === "VARIABLE_ALIAS") {
    if (seen.has(value.id)) return null;
    seen.add(value.id);
    const aliased = await figma.variables.getVariableByIdAsync(value.id);
    if (!aliased || aliased.resolvedType !== "COLOR") return null;
    // Try the direct mode-id lookup first — works when the alias points to
    // another variable in the same collection (same mode ids).
    var aliasedValue = aliased.valuesByMode[modeId];
    // If that misses, the alias crosses collection boundaries. Match modes
    // by NAME (e.g. "Light" → "Light", "Dark" → "Dark") instead of falling
    // back to whatever mode happens to be listed first — that fallback was
    // picking the wrong side for extended collections like "Helios" whose
    // variables alias to variables in the parent "Colors" collection.
    if (aliasedValue === undefined && modeName) {
      const aliasedCollection = await figma.variables.getVariableCollectionByIdAsync(aliased.variableCollectionId);
      if (aliasedCollection) {
        const matching = aliasedCollection.modes.find(function (m) { return m.name === modeName; });
        if (matching) aliasedValue = aliased.valuesByMode[matching.modeId];
      }
    }
    // Last resort: any mode at all. Better to show the wrong side than
    // nothing at all when neither id nor name match.
    if (aliasedValue === undefined) {
      const firstKey = Object.keys(aliased.valuesByMode)[0];
      if (firstKey) aliasedValue = aliased.valuesByMode[firstKey];
    }
    return resolveAlias(aliasedValue, modeId, modeName, seen);
  }
  if ("r" in value && "g" in value && "b" in value) return value;
  return null;
}

async function loadCollections() {
  const collections = await figma.variables.getLocalVariableCollectionsAsync();
  const result = [];
  // Tally so we can surface a single notify summarizing what happened.
  const debugStats = {
    totalCollections: collections.length,
    extendedCollections: 0,
    methodAvailable: typeof figma.variables.getLocalVariableCollectionsAsync === "function",
    nullSwatches: 0,
    resolvedSwatches: 0,
    extendedApiCalls: 0,
    extendedApiOK: 0,
  };

  for (const c of collections) {
    // Diagnostic: dump every collection's identifying properties so we can
    // see what Figma actually exposes for extended collections like Helios.
    // Visible via Figma desktop → Plugins → Development → Show/hide console.
    console.log("[VarPalette] collection",
      "name=", c.name,
      "id=", c.id,
      "isExtension=", c.isExtension,
      "parentVariableCollectionId=", c.parentVariableCollectionId,
      "rootVariableCollectionId=", c.rootVariableCollectionId,
      "remote=", c.remote,
      "modes=", c.modes,
      "variableCount=", c.variableIds.length);

    const variables = [];
    const iterModeNameById = {};
    for (const m of c.modes) iterModeNameById[m.modeId] = m.name;

    const looksExtended =
      !!c.isExtension ||
      !!c.parentVariableCollectionId ||
      !!c.rootVariableCollectionId ||
      (c.modes && c.modes.some(function (m) { return !!m.parentModeId; }));
    if (looksExtended) debugStats.extendedCollections++;

    for (const id of c.variableIds) {
      const v = await figma.variables.getVariableByIdAsync(id);
      if (!v || v.resolvedType !== "COLOR") continue;

      // ALWAYS try the extended-collection API first when it's available on
      // the variable. The docs are explicit: `valuesByMode` does not include
      // extension overrides — only `valuesByModeForCollectionAsync(c)` does.
      // For non-extended collections the call may throw or return the
      // variable's own valuesByMode shape — handle both.
      // Docs: https://developers.figma.com/docs/plugins/api/Variable/
      let extendedValues = null;
      if (typeof v.valuesByModeForCollectionAsync === "function") {
        debugStats.extendedApiCalls++;
        try {
          const result = await v.valuesByModeForCollectionAsync(c);
          if (result && typeof result === "object" && Object.keys(result).length) {
            extendedValues = result;
            debugStats.extendedApiOK++;
          }
          // Log only the first variable per collection to avoid console spam.
          if (variables.length === 0) {
            console.log("[VarPalette] valuesByModeForCollectionAsync",
              c.name + "::" + v.name,
              "result=", result,
              "expectedKeys=", c.modes.map(function (m) { return m.modeId; }));
          }
        } catch (e) {
          if (variables.length === 0) {
            console.warn("[VarPalette] valuesByModeForCollectionAsync threw for",
              c.name + "::" + v.name, e && e.message);
          }
          extendedValues = null;
        }
      }

      let owner = null;
      if (!extendedValues && v.variableCollectionId && v.variableCollectionId !== c.id) {
        owner = await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId);
      }

      const swatches = {};
      for (const mode of c.modes) {
        let raw;
        let source = "(none)";

        // Strategy 1: ExtendedVariableCollection.variableOverrides map.
        // Direct property access — no async. Only contains override values
        // (not inherited), so misses fall through to the next strategy.
        if (raw === undefined && c.variableOverrides && c.variableOverrides[v.id]) {
          const ov = c.variableOverrides[v.id][mode.modeId];
          if (ov !== undefined) {
            raw = ov;
            source = "variableOverrides[id][modeId]";
          }
        }

        // Strategy 2: valuesByModeForCollectionAsync result. Returns BOTH
        // overridden and inherited per the docs.
        if (raw === undefined && extendedValues) {
          raw = extendedValues[mode.modeId];
          if (raw !== undefined) {
            source = "extendedValues[modeId]";
          } else {
            // Some Figma builds key the map with a composite id; try
            // suffix matching as a fallback.
            const wanted = mode.modeId;
            const fallbackKey = Object.keys(extendedValues).find(function (k) {
              return k === wanted || k.indexOf(wanted) >= 0 || (k.split("/").pop() === wanted.split("/").pop());
            });
            if (fallbackKey) {
              raw = extendedValues[fallbackKey];
              source = "extendedValues[fallback:" + fallbackKey + "]";
            }
          }
        }

        // Strategy 3: extended mode's parentModeId — for any inherited
        // (un-overridden) value, the variable's own valuesByMode is keyed
        // by the PARENT collection's mode ids. Use the parentModeId carried
        // on each extended mode to look up the inherited value directly.
        if (raw === undefined && mode.parentModeId !== undefined) {
          const inh = v.valuesByMode[mode.parentModeId];
          if (inh !== undefined) {
            raw = inh;
            source = "valuesByMode[parentModeId:" + mode.parentModeId + "]";
          }
        }

        // Strategy 4: direct lookup by this collection's own modeId.
        if (raw === undefined) {
          raw = v.valuesByMode[mode.modeId];
          if (raw !== undefined) source = "valuesByMode[modeId]";
        }

        // Strategy 5: cross-collection mode-name match via owner collection.
        if (raw === undefined && owner) {
          const matching = owner.modes.find(function (m) { return m.name === mode.name; });
          if (matching) {
            raw = v.valuesByMode[matching.modeId];
            if (raw !== undefined) source = "owner.matchByName";
          }
        }
        const resolved = await resolveAlias(raw, mode.modeId, mode.name);
        swatches[mode.modeId] = resolved ? rgbToHex(resolved) : null;
        if (!resolved) {
          debugStats.nullSwatches++;
          console.warn("[VarPalette] No value for", c.name + "::" + v.name,
            "mode=", mode.name, "(", mode.modeId, ")",
            "source=", source,
            "raw=", raw,
            "looksExtended=", looksExtended,
            "extendedValuesKeys=", extendedValues ? Object.keys(extendedValues) : null,
            "ownerCollection=", v.variableCollectionId,
            "thisCollection=", c.id,
            "valueKeys=", Object.keys(v.valuesByMode));
        } else {
          debugStats.resolvedSwatches++;
        }
      }
      variables.push({
        id: v.id,
        name: v.name,
        description: v.description || "",
        valuesByMode: swatches,
      });
    }
    if (variables.length === 0) continue;
    result.push({
      id: c.id,
      name: c.name,
      modes: c.modes.map((m) => ({ modeId: m.modeId, name: m.name })),
      defaultModeId: c.defaultModeId,
      variables,
    });
  }
  // Surface a one-shot summary so you can see the diagnostic state without
  // opening the dev console. Fires unconditionally so we know the latest
  // build is actually running.
  console.log("[VarPalette] loadCollections summary", debugStats);
  figma.notify(
    "VarPalette[v3] cols=" + debugStats.totalCollections +
    " ext=" + debugStats.extendedCollections +
    " apiCalls=" + debugStats.extendedApiCalls +
    " apiOK=" + debugStats.extendedApiOK +
    " null=" + debugStats.nullSwatches +
    " ok=" + debugStats.resolvedSwatches,
    { timeout: 12000 }
  );
  return result;
}

function hexToRgb(hex) {
  const h = (hex || "#000000").replace("#", "");
  // Support both 6-char (RRGGBB), 3-char shorthand (RGB), and 8-char with
  // alpha (RRGGBBAA). loadCollections() emits 8-char hex when a variable's
  // value has alpha < 1, so we must round-trip the alpha here — otherwise
  // every paint we construct in buildPaletteFrame becomes fully opaque.
  const expanded = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const rgbHex = expanded.slice(0, 6);
  const num = parseInt(rgbHex, 16);
  const out = {
    r: ((num >> 16) & 255) / 255,
    g: ((num >> 8) & 255) / 255,
    b: (num & 255) / 255,
  };
  if (expanded.length >= 8) {
    out.a = parseInt(expanded.slice(6, 8), 16) / 255;
  }
  return out;
}

// HSV converters operating on RGB channels in 0..1.
// rgbToHsvFloat returns h ∈ 0..360, s/v ∈ 0..1.
// hsvToRgbFloat takes the same ranges and returns r/g/b ∈ 0..1.
function rgbToHsvFloat(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h: h, s: max === 0 ? 0 : d / max, v: max };
}
function hsvToRgbFloat(h, s, v) {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r, g, b;
  if (h < 60) { r = c; g = x; b = 0; }
  else if (h < 120) { r = x; g = c; b = 0; }
  else if (h < 180) { r = 0; g = c; b = x; }
  else if (h < 240) { r = 0; g = x; b = c; }
  else if (h < 300) { r = x; g = 0; b = c; }
  else { r = c; g = 0; b = x; }
  return { r: r + m, g: g + m, b: b + m };
}

// Compute the per-step base color after applying the outer-saturation-boost
// curve. As you move outward from the 500 anchor (light: i=5, dark: i=0)
// toward the most-shifted step (light: i=0, dark: i=5), saturation grows
// linearly from S₀ toward S₀ + boost·(1 − S₀). Anchor stays at S₀; with
// boost=0 every step stays at S₀ (off).
//   stepS = S₀ + d × boost × (1 − S₀)
// Achromatic input (s=0) has no hue to anchor to — return the literal base.
function boostedBaseForStep(baseHex, mode, i, outerSaturationBoost) {
  const baseRgb = hexToRgb(baseHex);
  if (!outerSaturationBoost) return baseRgb;
  const hsv = rgbToHsvFloat(baseRgb.r, baseRgb.g, baseRgb.b);
  if (hsv.s === 0) return baseRgb;
  const anchorI = mode === "dark" ? 0 : 5;
  const distance = Math.abs(i - anchorI) / 5;
  const stepS = hsv.s + distance * outerSaturationBoost * (1 - hsv.s);
  return hsvToRgbFloat(hsv.h, stepS, hsv.v);
}

function modeStyle(modeName) {
  const lower = (modeName || "").toLowerCase();
  if (lower === "light") {
    return { bg: { r: 1, g: 1, b: 1 }, text: { r: 0.102, g: 0.102, b: 0.102 } };
  }
  if (lower === "dark") {
    return { bg: { r: 0.102, g: 0.102, b: 0.102 }, text: { r: 1, g: 1, b: 1 } };
  }
  return null;
}

async function resolveAliasOneLevel(variable, modeId) {
  if (!variable || !modeId) return null;
  const value = variable.valuesByMode[modeId];
  if (!value || typeof value !== "object" || value.type !== "VARIABLE_ALIAS") return null;
  const target = await figma.variables.getVariableByIdAsync(value.id);
  return (target && target.resolvedType === "COLOR") ? target : null;
}

async function buildPaletteFrame(groups, options, frameTitle) {
  const { swatchSize, gap, columns, includeName, includeHex, bindVariable, bindAlias, singleRow } = options;

  const groupStyles = groups.map((g) => modeStyle(g.modeName));
  const allSame = groupStyles.length > 0 && groupStyles.every((s) => s && groupStyles[0] && s.bg.r === groupStyles[0].bg.r);
  const rootStyle = allSame ? groupStyles[0] : null;

  const root = figma.createFrame();
  root.name = frameTitle || "Color Palette";
  root.layoutMode = "VERTICAL";
  root.itemSpacing = gap * 2;
  root.paddingLeft = root.paddingRight = root.paddingTop = root.paddingBottom = gap * 2;
  root.primaryAxisSizingMode = "AUTO";
  root.counterAxisSizingMode = "AUTO";
  root.fills = [{ type: "SOLID", color: rootStyle ? rootStyle.bg : { r: 1, g: 1, b: 1 } }];
  root.cornerRadius = 12;

  if (frameTitle) {
    const heading = figma.createText();
    heading.fontName = FONT_BOLD;
    heading.characters = frameTitle;
    heading.fontSize = 20;
    if (rootStyle) heading.fills = [{ type: "SOLID", color: rootStyle.text }];
    root.appendChild(heading);
  }

  for (const group of groups) {
    const sectionStyle = modeStyle(group.modeName);
    const textStyle = sectionStyle || rootStyle;

    const section = figma.createFrame();
    section.name = group.label;
    section.layoutMode = "VERTICAL";
    section.itemSpacing = gap;
    section.primaryAxisSizingMode = "AUTO";
    section.counterAxisSizingMode = "AUTO";
    if (sectionStyle && !rootStyle) {
      section.fills = [{ type: "SOLID", color: sectionStyle.bg }];
      section.paddingLeft = section.paddingRight = section.paddingTop = section.paddingBottom = gap;
      section.cornerRadius = 8;
    } else {
      section.fills = [];
    }

    if (group.label) {
      const label = figma.createText();
      label.fontName = FONT_BOLD;
      label.characters = group.label;
      label.fontSize = 14;
      if (textStyle) label.fills = [{ type: "SOLID", color: textStyle.text }];
      section.appendChild(label);
    }

    const grid = figma.createFrame();
    grid.name = "Swatches";
    grid.layoutMode = "HORIZONTAL";
    grid.itemSpacing = gap;
    grid.counterAxisSizingMode = "AUTO";
    grid.fills = [];
    if (singleRow) {
      grid.layoutWrap = "NO_WRAP";
      grid.primaryAxisSizingMode = "AUTO";
    } else {
      grid.layoutWrap = "WRAP";
      grid.counterAxisSpacing = gap;
      grid.primaryAxisSizingMode = "FIXED";
      grid.resize(columns * swatchSize + (columns - 1) * gap, grid.height);
    }

    for (const item of group.items) {
      const variable = await figma.variables.getVariableByIdAsync(item.variableId);

      const swatch = figma.createFrame();
      swatch.name = item.name;
      swatch.layoutMode = "VERTICAL";
      swatch.itemSpacing = 8;
      swatch.primaryAxisSizingMode = "AUTO";
      swatch.counterAxisSizingMode = "FIXED";
      swatch.resize(swatchSize, swatch.height);
      swatch.fills = [];

      const block = figma.createRectangle();
      block.name = item.name;
      block.resize(swatchSize, Math.round((swatchSize * 2) / 3));
      block.cornerRadius = 8;
      const baseColor = item.hex ? hexToRgb(item.hex) : { r: 0, g: 0, b: 0 };
      const fill = { type: "SOLID", color: { r: baseColor.r, g: baseColor.g, b: baseColor.b } };
      // Variables with alpha < 1 round-trip through `valuesByMode` as
      // 8-char hex; preserve that as the paint's opacity so the rendered
      // swatch matches what the variable resolves to. setBoundVariableForPaint
      // below only binds the color channel, leaving opacity intact.
      if (baseColor.a !== undefined && baseColor.a < 1) {
        fill.opacity = baseColor.a;
      }
      let bound = false;
      if (bindVariable && variable) {
        block.fills = [figma.variables.setBoundVariableForPaint(fill, "color", variable)];
        bound = true;
      } else if (bindAlias && variable) {
        const target = await resolveAliasOneLevel(variable, group.modeId);
        if (target) {
          block.fills = [figma.variables.setBoundVariableForPaint(fill, "color", target)];
          bound = true;
        }
      }
      if (!bound) block.fills = [fill];
      block.strokes = [{ type: "SOLID", color: { r: 0, g: 0, b: 0 }, opacity: 0.08 }];
      block.strokeWeight = 1;
      swatch.appendChild(block);

      if (includeName) {
        const nameParts = item.name.split("/");
        const nameText = figma.createText();
        nameText.fontName = FONT;
        nameText.characters = nameParts[nameParts.length - 1];
        nameText.fontSize = 12;
        if (textStyle) nameText.fills = [{ type: "SOLID", color: textStyle.text }];
        swatch.appendChild(nameText);
        nameText.layoutSizingHorizontal = "FILL";
      }
      if (includeHex && item.hex) {
        const hexText = figma.createText();
        hexText.fontName = FONT;
        hexText.characters = item.hex.toUpperCase();
        hexText.fontSize = 11;
        hexText.opacity = 0.6;
        if (textStyle) hexText.fills = [{ type: "SOLID", color: textStyle.text }];
        swatch.appendChild(hexText);
        hexText.layoutSizingHorizontal = "FILL";
      }

      grid.appendChild(swatch);
    }

    section.appendChild(grid);
    root.appendChild(section);
  }

  return root;
}

function partitionGroupsByPrefix(groups) {
  const prefixOrder = [];
  const byPrefix = new Map();
  for (const group of groups) {
    const itemsByPrefix = new Map();
    for (const item of group.items) {
      const parts = item.name.split("/");
      const prefix = parts.length > 1 ? parts.slice(0, -1).join("/") : "Ungrouped";
      if (!itemsByPrefix.has(prefix)) itemsByPrefix.set(prefix, []);
      itemsByPrefix.get(prefix).push(item);
    }
    for (const [prefix, items] of itemsByPrefix) {
      if (!byPrefix.has(prefix)) {
        byPrefix.set(prefix, []);
        prefixOrder.push(prefix);
      }
      byPrefix.get(prefix).push({ label: group.label, modeName: group.modeName, modeId: group.modeId, items });
    }
  }
  return prefixOrder.map((p) => ({ prefix: p, groups: byPrefix.get(p) }));
}

async function createPalette(payload) {
  await Promise.all([figma.loadFontAsync(FONT), figma.loadFontAsync(FONT_BOLD)]);

  const { groups, title, splitByGroup, gap } = payload;
  const center = figma.viewport.center;

  const partitions = splitByGroup
    ? partitionGroupsByPrefix(groups)
    : [{ prefix: null, groups: groups }];

  const frames = [];
  let xOffset = 0;
  for (const part of partitions) {
    const leafName = part.prefix ? part.prefix.split("/").pop() : null;
    const frameTitle = leafName
      ? (title ? title + " · " + leafName : leafName)
      : title;
    const frame = await buildPaletteFrame(part.groups, payload, frameTitle);
    figma.currentPage.appendChild(frame);
    frame.x = center.x + xOffset;
    frame.y = center.y;
    xOffset += frame.width + gap * 4;
    frames.push(frame);
  }

  figma.currentPage.selection = frames;
  return {
    id: frames[0] ? frames[0].id : null,
    name: frames[0] ? frames[0].name : "",
    count: frames.length,
  };
}

async function buildCollectionLookup() {
  const collections = await figma.variables.getLocalVariableCollectionsAsync();
  const byName = new Map();
  for (const collection of collections) {
    const modeIdByName = new Map();
    for (const m of collection.modes) modeIdByName.set(m.name, m.modeId);
    const varsByName = new Map();
    for (const id of collection.variableIds) {
      const v = await figma.variables.getVariableByIdAsync(id);
      if (!v || v.resolvedType !== "COLOR") continue;
      varsByName.set(v.name, v);
    }
    byName.set(collection.name, { collection, modeIdByName, varsByName });
  }
  return byName;
}

function findCandidateRectangles(node, out) {
  if (node.type === "RECTANGLE") {
    if (Array.isArray(node.fills) && node.fills.length === 1) {
      const fill = node.fills[0];
      if (fill.type === "SOLID" && node.name) out.push(node);
    }
    return;
  }
  if ("children" in node) {
    for (const child of node.children) findCandidateRectangles(child, out);
  }
}

function findSectionContext(rect, lookup) {
  let parent = rect.parent;
  while (parent && parent.type !== "PAGE") {
    const name = parent.name || "";
    const sepIdx = name.indexOf(" · ");
    if (sepIdx >= 0) {
      const collName = name.slice(0, sepIdx);
      const modeName = name.slice(sepIdx + 3);
      const entry = lookup.get(collName);
      if (entry) {
        const modeId = entry.modeIdByName.get(modeName) || entry.collection.defaultModeId;
        return { entry, modeId };
      }
    } else if (lookup.has(name)) {
      const entry = lookup.get(name);
      return { entry, modeId: entry.collection.defaultModeId };
    }
    parent = parent.parent;
  }
  return null;
}

function findVariableGlobally(name, lookup) {
  for (const entry of lookup.values()) {
    const v = entry.varsByName.get(name);
    if (v) return { entry, variable: v, modeId: entry.collection.defaultModeId };
  }
  return null;
}

// Map a variable/rect name to which ramp half it belongs to, based on the
// final "/"-segment (the step label). Returns "light" | "dark" | null.
function classifyRampRange(name) {
  if (!name) return null;
  const step = name.split("/").pop();
  let idx = RAMP_STEP_NAMES.indexOf(step);
  if (idx < 0) idx = LEGACY_RAMP_STEP_NAMES.indexOf(step);
  if (idx < 0) return null;
  return idx <= 5 ? "light" : "dark";
}

async function updateVariablesFromSelection(opts) {
  opts = opts || {};
  const includeLight = opts.includeLight !== false;
  const includeDark = opts.includeDark !== false;
  // Filter only when exactly one range is checked; both-checked and
  // neither-checked both mean "update everything".
  const filterActive = includeLight !== includeDark;

  const selection = figma.currentPage.selection;
  if (!selection.length) {
    figma.notify("Select a palette frame first", { error: true });
    return { updated: 0, aliased: 0, skippedNoMatch: 0, skippedSelf: 0, skippedNoFill: 0, skippedOutOfRange: 0 };
  }

  const lookup = await buildCollectionLookup();
  if (!lookup.size) {
    figma.notify("No local color variables found", { error: true });
    return { updated: 0, aliased: 0, skippedNoMatch: 0, skippedSelf: 0, skippedNoFill: 0, skippedOutOfRange: 0 };
  }

  const rects = [];
  let skippedNoFill = 0;
  for (const node of selection) {
    if (node.type === "RECTANGLE") {
      const isCandidate =
        Array.isArray(node.fills) &&
        node.fills.length === 1 &&
        node.fills[0].type === "SOLID" &&
        node.name;
      if (isCandidate) rects.push(node);
      else skippedNoFill++;
    } else if ("children" in node) {
      findCandidateRectangles(node, rects);
    }
  }

  let updated = 0;
  let aliased = 0;
  let skippedNoMatch = 0;
  let skippedSelf = 0;
  let skippedOutOfRange = 0;

  for (const rect of rects) {
    const fill = rect.fills[0];
    const ctx = findSectionContext(rect, lookup);
    let entry = ctx ? ctx.entry : null;
    let modeId = ctx ? ctx.modeId : null;
    let variable = entry ? entry.varsByName.get(rect.name) : null;

    if (!variable) {
      const global = findVariableGlobally(rect.name, lookup);
      if (global) {
        entry = global.entry;
        variable = global.variable;
        modeId = global.modeId;
      }
    }

    if (!variable || !modeId) {
      skippedNoMatch++;
      continue;
    }

    if (filterActive) {
      const range = classifyRampRange(rect.name);
      const allowed = (range === "light" && includeLight) || (range === "dark" && includeDark);
      if (!allowed) {
        skippedOutOfRange++;
        continue;
      }
    }

    const isBound = !!(fill.boundVariables && fill.boundVariables.color);
    if (isBound) {
      const aliasId = fill.boundVariables.color.id;
      if (aliasId === variable.id) {
        skippedSelf++;
        continue;
      }
      try {
        variable.setValueForMode(modeId, { type: "VARIABLE_ALIAS", id: aliasId });
        aliased++;
      } catch (e) {
        skippedNoMatch++;
      }
    } else {
      const color = { r: fill.color.r, g: fill.color.g, b: fill.color.b };
      const opacity = typeof fill.opacity === "number" ? fill.opacity : 1;
      if (opacity < 1) color.a = opacity;
      variable.setValueForMode(modeId, color);
      updated++;
    }
  }

  const summary = [];
  if (updated) summary.push(updated + " color" + (updated === 1 ? "" : "s"));
  if (aliased) summary.push(aliased + " alias" + (aliased === 1 ? "" : "es"));
  if (!summary.length) summary.push("0 updated");
  const skips = [];
  if (skippedNoMatch) skips.push(skippedNoMatch + " unmatched");
  if (skippedSelf) skips.push(skippedSelf + " self-alias");
  if (skippedNoFill) skips.push(skippedNoFill + " no fill");
  if (skippedOutOfRange) skips.push(skippedOutOfRange + " out of range");
  let msg = "Updated: " + summary.join(", ");
  if (skips.length) msg += " (" + skips.join(", ") + " skipped)";
  figma.notify(msg);

  return { updated, aliased, skippedNoMatch, skippedSelf, skippedNoFill, skippedOutOfRange };
}

const SETTINGS_KEY = "variable-palette:settings";

function findFillRectangles(selection, requireBound) {
  const out = [];
  function walk(node) {
    if (node.type === "RECTANGLE") {
      if (
        Array.isArray(node.fills) &&
        node.fills.length === 1 &&
        node.fills[0].type === "SOLID" &&
        node.name
      ) {
        const isBound = !!(node.fills[0].boundVariables && node.fills[0].boundVariables.color);
        if (requireBound === true && isBound) out.push(node);
        else if (requireBound === false && !isBound) out.push(node);
        else if (requireBound === undefined) out.push(node);
      }
      return;
    }
    if ("children" in node) {
      for (const child of node.children) walk(child);
    }
  }
  for (const node of selection) walk(node);
  return out;
}

async function connectBindings() {
  const selection = figma.currentPage.selection;
  if (!selection.length) {
    figma.notify("Select a palette frame first", { error: true });
    return { connected: 0, skipped: 0 };
  }
  const lookup = await buildCollectionLookup();
  const rects = findFillRectangles(selection, undefined);

  let connected = 0;
  let skipped = 0;
  for (const rect of rects) {
    const ctx = findSectionContext(rect, lookup);
    let variable = ctx ? ctx.entry.varsByName.get(rect.name) : null;
    if (!variable) {
      const global = findVariableGlobally(rect.name, lookup);
      if (global) variable = global.variable;
    }
    if (!variable) {
      skipped++;
      continue;
    }
    const oldPaint = rect.fills[0];
    const paint = { type: "SOLID", color: oldPaint.color };
    if (typeof oldPaint.opacity === "number") paint.opacity = oldPaint.opacity;
    rect.fills = [figma.variables.setBoundVariableForPaint(paint, "color", variable)];
    connected++;
  }

  figma.notify("Connected " + connected + (skipped ? " (" + skipped + " unmatched)" : ""));
  return { connected: connected, skipped: skipped };
}

async function disconnectBindings() {
  const selection = figma.currentPage.selection;
  if (!selection.length) {
    figma.notify("Select a palette frame first", { error: true });
    return { disconnected: 0 };
  }
  const lookup = await buildCollectionLookup();
  const rects = findFillRectangles(selection, true);

  let disconnected = 0;
  for (const rect of rects) {
    const fill = rect.fills[0];
    const ctx = findSectionContext(rect, lookup);
    const modeId = ctx ? ctx.modeId : null;
    let color = { r: fill.color.r, g: fill.color.g, b: fill.color.b };

    const boundId = fill.boundVariables.color.id;
    const variable = await figma.variables.getVariableByIdAsync(boundId);
    if (variable && modeId) {
      const raw = variable.valuesByMode[modeId];
      const resolved = await resolveAlias(raw, modeId);
      if (resolved) color = { r: resolved.r, g: resolved.g, b: resolved.b };
    }

    const newPaint = { type: "SOLID", color: color };
    if (typeof fill.opacity === "number") newPaint.opacity = fill.opacity;
    rect.fills = [newPaint];
    disconnected++;
  }

  figma.notify("Disconnected " + disconnected);
  return { disconnected: disconnected };
}

async function sortGroupAlphabetical({ collectionId, groupPrefix, direction, scope }) {
  const collection = await figma.variables.getVariableCollectionByIdAsync(collectionId);
  if (!collection) {
    figma.notify("Collection not found", { error: true });
    return { sorted: 0 };
  }
  const prefixSlash = groupPrefix + "/";
  const isDesc = direction === "desc";
  const mode = scope || "all";

  // Collect every variable under the prefix
  const allUnderPrefix = [];
  for (const id of collection.variableIds) {
    const v = await figma.variables.getVariableByIdAsync(id);
    if (!v) continue;
    if (!v.name.startsWith(prefixSlash)) continue;
    allUnderPrefix.push(v);
  }
  if (!allUnderPrefix.length) {
    figma.notify("No variables found under " + groupPrefix);
    return { sorted: 0 };
  }

  // Build the list of "groups" to recreate. Each group is a batch whose
  // variables get sorted together, then created sequentially. Multiple groups
  // are processed in order: the first group becomes oldest (bottom), the
  // last becomes newest (top). For "leaves" we order folders so that the
  // folder containing the originally-newest variable ends up newest again,
  // preserving folder display order.
  let buckets;
  if (mode === "direct") {
    const direct = allUnderPrefix.filter((v) => {
      const remaining = v.name.slice(prefixSlash.length);
      return remaining.indexOf("/") === -1;
    });
    buckets = [{ vars: direct }];
  } else if (mode === "leaves") {
    const byParent = new Map();
    for (const v of allUnderPrefix) {
      const lastSlash = v.name.lastIndexOf("/");
      const parent = v.name.slice(0, lastSlash);
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(v);
    }
    const ordered = [];
    for (const parent of byParent.keys()) {
      const vars = byParent.get(parent);
      let minIdx = Infinity;
      for (const v of vars) {
        const i = collection.variableIds.indexOf(v.id);
        if (i >= 0 && i < minIdx) minIdx = i;
      }
      ordered.push({ parent: parent, vars: vars, minIdx: minIdx });
    }
    // Highest index = oldest = process first; lowest index = newest = process last.
    ordered.sort((a, b) => b.minIdx - a.minIdx);
    buckets = ordered.map((o) => ({ vars: o.vars }));
  } else {
    buckets = [{ vars: allUnderPrefix.slice() }];
  }

  // Drop empty / single-variable buckets — nothing to sort
  buckets = buckets.filter((b) => b.vars.length > 1);
  if (!buckets.length) {
    figma.notify("Nothing to sort");
    return { sorted: 0 };
  }

  // Snapshot every variable across every bucket
  const snapshotsByBucket = buckets.map((b) =>
    b.vars.map((v) => ({
      oldId: v.id,
      name: v.name,
      resolvedType: v.resolvedType,
      description: v.description || "",
      scopes: v.scopes ? v.scopes.slice() : null,
      hiddenFromPublishing: v.hiddenFromPublishing,
      valuesByMode: Object.assign({}, v.valuesByMode),
    }))
  );

  // Delete every targeted variable up-front so all IDs are freed before we
  // start recreating (avoids name conflicts during recreation).
  for (const b of buckets) {
    for (const v of b.vars) {
      try { v.remove(); } catch (e) { /* ignore */ }
    }
  }

  // Recreate. For each bucket: sort alphabetically, reverse for creation order
  // so alphabetically-first lands newest = at top within that bucket.
  const oldIdToNew = new Map();
  let totalSorted = 0;
  for (const snaps of snapshotsByBucket) {
    snaps.sort((a, b) => {
      if (a.name < b.name) return isDesc ? 1 : -1;
      if (a.name > b.name) return isDesc ? -1 : 1;
      return 0;
    });
    const creationOrder = snaps.slice().reverse();
    for (const s of creationOrder) {
      const newVar = figma.variables.createVariable(s.name, collection, s.resolvedType);
      if (s.description) {
        try { newVar.description = s.description; } catch (e) {}
      }
      if (s.scopes && s.scopes.length) {
        try { newVar.scopes = s.scopes; } catch (e) {}
      }
      if (s.hiddenFromPublishing !== undefined) {
        try { newVar.hiddenFromPublishing = s.hiddenFromPublishing; } catch (e) {}
      }
      oldIdToNew.set(s.oldId, newVar);
    }
    totalSorted += snaps.length;
  }

  // Now set values across all recreated variables, remapping internal aliases.
  for (const snaps of snapshotsByBucket) {
    for (const s of snaps) {
      const newVar = oldIdToNew.get(s.oldId);
      if (!newVar) continue;
      const modes = Object.keys(s.valuesByMode);
      for (const modeId of modes) {
        const value = s.valuesByMode[modeId];
        let mapped = value;
        if (
          value && typeof value === "object" &&
          value.type === "VARIABLE_ALIAS" &&
          oldIdToNew.has(value.id)
        ) {
          mapped = { type: "VARIABLE_ALIAS", id: oldIdToNew.get(value.id).id };
        }
        try { newVar.setValueForMode(modeId, mapped); } catch (e) {}
      }
    }
  }

  figma.notify("Sorted " + totalSorted + " variables");
  return { sorted: totalSorted };
}

async function reconnectBrokenBindings({ search }) {
  const selection = figma.currentPage.selection;
  if (!selection.length) {
    figma.notify("Select nodes first", { error: true });
    return { reconnected: 0, missing: 0, skipped: 0 };
  }

  // Build name -> active color variable lookup.
  const activeByName = new Map();
  const collections = await figma.variables.getLocalVariableCollectionsAsync();
  for (const c of collections) {
    for (const id of c.variableIds) {
      const v = await figma.variables.getVariableByIdAsync(id);
      if (v && v.resolvedType === "COLOR") activeByName.set(v.name, v);
    }
  }

  const searchLower = (search || "").toLowerCase();
  let reconnected = 0;
  let missing = 0;
  let skipped = 0;

  async function maybeRebindFill(fill, nameFromVar, nodeName) {
    let name = nameFromVar;
    if (!name && nodeName && nodeName.indexOf("/") !== -1) name = nodeName;
    if (!name) {
      missing++;
      return fill;
    }
    if (searchLower && name.toLowerCase().indexOf(searchLower) === -1) {
      skipped++;
      return fill;
    }
    const active = activeByName.get(name);
    const boundId = fill.boundVariables.color.id;
    if (!active) {
      missing++;
      return fill;
    }
    if (active.id === boundId) {
      // already correctly bound
      return fill;
    }
    const newPaint = { type: "SOLID", color: fill.color };
    if (typeof fill.opacity === "number") newPaint.opacity = fill.opacity;
    const bound = figma.variables.setBoundVariableForPaint(newPaint, "color", active);
    reconnected++;
    return bound;
  }

  async function processPaints(paints, nodeName) {
    if (!Array.isArray(paints)) return null;
    let changed = false;
    const out = [];
    for (const fill of paints) {
      if (
        fill.type !== "SOLID" ||
        !fill.boundVariables ||
        !fill.boundVariables.color
      ) {
        out.push(fill);
        continue;
      }
      const boundId = fill.boundVariables.color.id;
      const boundVar = await figma.variables.getVariableByIdAsync(boundId);
      const nameFromVar = boundVar ? boundVar.name : null;
      const replaced = await maybeRebindFill(fill, nameFromVar, nodeName);
      if (replaced !== fill) changed = true;
      out.push(replaced);
    }
    return changed ? out : null;
  }

  async function processNode(node) {
    if ("fills" in node) {
      const next = await processPaints(node.fills, node.name);
      if (next) node.fills = next;
    }
    if ("strokes" in node) {
      const next = await processPaints(node.strokes, node.name);
      if (next) node.strokes = next;
    }
    if ("children" in node) {
      for (const child of node.children) {
        await processNode(child);
      }
    }
  }

  for (const node of selection) await processNode(node);

  const parts = ["Reconnected " + reconnected];
  if (missing) parts.push(missing + " missing");
  if (skipped) parts.push(skipped + " skipped");
  figma.notify(parts.join(", "));
  return { reconnected: reconnected, missing: missing, skipped: skipped };
}

async function pickColorFromSelection() {
  const sel = figma.currentPage.selection;
  if (!sel.length) return null;
  const toHex = (v) => {
    let s = Math.round(v * 255).toString(16);
    if (s.length < 2) s = "0" + s;
    return s;
  };
  for (const node of sel) {
    if (!("fills" in node) || !Array.isArray(node.fills)) continue;
    for (const fill of node.fills) {
      if (fill.type !== "SOLID") continue;
      if (fill.visible === false) continue;
      let color = { r: fill.color.r, g: fill.color.g, b: fill.color.b };
      if (fill.boundVariables && fill.boundVariables.color) {
        const v = await figma.variables.getVariableByIdAsync(fill.boundVariables.color.id);
        if (v && v.resolvedType === "COLOR") {
          const collection = await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId);
          const modeId = collection ? collection.defaultModeId : null;
          const raw = modeId ? v.valuesByMode[modeId] : null;
          const resolved = await resolveAlias(raw, modeId);
          if (resolved) color = { r: resolved.r, g: resolved.g, b: resolved.b };
        }
      }
      return ("#" + toHex(color.r) + toHex(color.g) + toHex(color.b)).toUpperCase();
    }
  }
  return null;
}

// Step index (0..11) → human-friendly step name.
// Light steps: 0..5  Dark steps: 6..11.
const RAMP_STEP_NAMES = [
  "000", "100", "200", "300", "400", "500 (Light)",
  "500 (Dark)", "600", "700", "800", "900", "1000",
];
// Legacy zero-padded names from previous plugin versions, kept so we can
// rename existing variables to the new naming without breaking aliases.
const LEGACY_RAMP_STEP_NAMES = [
  "00", "01", "02", "03", "04", "05",
  "06", "07", "08", "09", "10", "11",
];

function rampTArray(mode, intensity) {
  const defaults = mode === "dark"
    ? [1.000, 0.785, 0.616, 0.483, 0.380, 0.298]
    : [0.65, 0.57, 0.46, 0.34, 0.19, 0.00];
  const baseAnchor = mode === "dark" ? 1.0 : 0.0;
  const out = [];
  const i01 = typeof intensity === "number" ? intensity : 0.5;
  for (let i = 0; i < defaults.length; i++) {
    const extreme = 1 - i / (defaults.length - 1);
    const def = defaults[i];
    let t;
    if (i01 <= 0.5) {
      const k = i01 / 0.5;
      t = baseAnchor * (1 - k) + def * k;
    } else {
      const k = (i01 - 0.5) / 0.5;
      t = def * (1 - k) + extreme * k;
    }
    out.push(t);
  }
  return out;
}

async function generateRampSection({ baseHex, mode, collection, modeId, prefix, existingByName, intensity, outerSaturationBoost }) {
  const isDark = mode === "dark";
  const T = rampTArray(mode, intensity);
  const indexBase = isDark ? 6 : 0;

  let created = 0;
  let overwritten = 0;
  // Iterate in reverse so the lowest step number is created LAST.
  // Figma displays variables newest-first within a folder, so creating
  // 05 → 00 (light) or 11 → 06 (dark) places 00 / 06 at the top of the list.
  for (let i = T.length - 1; i >= 0; i--) {
    const t = T[i];
    // Per-step boosted base — saturation pushed outward from the 500
    // anchor. With outerSaturationBoost = 0 this collapses to the literal
    // base (anchor's S₀) at every step.
    const stepBase = boostedBaseForStep(baseHex, mode, i, outerSaturationBoost || 0);
    const baseR = stepBase.r * 255;
    const baseG = stepBase.g * 255;
    const baseB = stepBase.b * 255;
    let r, g, b;
    if (isDark) {
      r = Math.round(baseR * t) / 255;
      g = Math.round(baseG * t) / 255;
      b = Math.round(baseB * t) / 255;
    } else {
      r = Math.round(baseR + (255 - baseR) * t) / 255;
      g = Math.round(baseG + (255 - baseG) * t) / 255;
      b = Math.round(baseB + (255 - baseB) * t) / 255;
    }
    const stepNum = i + indexBase;
    const name = prefix + "/" + RAMP_STEP_NAMES[stepNum];
    let v = existingByName.get(name);
    if (v) {
      v.setValueForMode(modeId, { r: r, g: g, b: b });
      overwritten++;
    } else {
      v = figma.variables.createVariable(name, collection, "COLOR");
      v.setValueForMode(modeId, { r: r, g: g, b: b });
      existingByName.set(name, v);
      created++;
    }
  }
  return { created: created, overwritten: overwritten };
}

function rampOpacityArray(mode, intensity) {
  const defaults = mode === "dark"
    ? [1.00, 0.78, 0.62, 0.48, 0.38, 0.30]
    : [0.34, 0.44, 0.54, 0.66, 0.81, 1.00];
  const baseAnchor = 1.0;
  const i01 = typeof intensity === "number" ? intensity : 0.5;
  const out = [];
  for (let i = 0; i < defaults.length; i++) {
    const extreme = mode === "dark"
      ? 1 - i / (defaults.length - 1)
      : i / (defaults.length - 1);
    const def = defaults[i];
    let a;
    if (i01 <= 0.5) {
      const k = i01 / 0.5;
      a = baseAnchor * (1 - k) + def * k;
    } else {
      const k = (i01 - 0.5) / 0.5;
      a = def * (1 - k) + extreme * k;
    }
    out.push(a);
  }
  return out;
}

async function generateOpacitySection({ baseHex, opacities, indexBase, collection, modeId, opacityPrefix, existingByName, outerSaturationBoost }) {
  // indexBase encodes which side this is — 0 for light (anchor at i=5),
  // 6 for dark (anchor at i=0). Pass that on as the `mode` param so
  // boostedBaseForStep picks the right anchor.
  const mode = indexBase === 6 ? "dark" : "light";
  let created = 0;
  let overwritten = 0;
  for (let i = opacities.length - 1; i >= 0; i--) {
    // Round to whole percent so stored values match the displayed "44%" labels
    // (e.g. 0.4424 → 0.44) and avoid surfaced fractional opacities.
    const a = Math.round(opacities[i] * 100) / 100;
    const stepNum = i + indexBase;
    const name = opacityPrefix + "/" + RAMP_STEP_NAMES[stepNum];
    // Per-step boosted base — same curve as the opaque ramp uses.
    const base = boostedBaseForStep(baseHex, mode, i, outerSaturationBoost || 0);
    const value = { r: base.r, g: base.g, b: base.b, a: a };
    let v = existingByName.get(name);
    if (v) {
      v.setValueForMode(modeId, value);
      overwritten++;
    } else {
      v = figma.variables.createVariable(name, collection, "COLOR");
      v.setValueForMode(modeId, value);
      existingByName.set(name, v);
      created++;
    }
  }
  return { created: created, overwritten: overwritten };
}

// Rename a variable in-place to migrate an old layout to the desired layout.
// Renaming preserves the variable's ID so any aliases that consume it keep
// working. Skips when the target already exists to avoid name collisions.
function migrateVariableName(existingByName, oldName, newName) {
  if (oldName === newName) return false;
  if (existingByName.has(newName)) return false;
  const v = existingByName.get(oldName);
  if (!v) return false;
  v.name = newName;
  existingByName.delete(oldName);
  existingByName.set(newName, v);
  return true;
}

// Migrate every legacy/alternate-layout name for a step set onto the desired
// group path so the generation that follows updates the same variables (and
// therefore preserves all aliases pointing at them).
function migrateRampGroup(existingByName, prefix, desiredGroup, alternateGroups) {
  for (let i = 0; i < RAMP_STEP_NAMES.length; i++) {
    const target = desiredGroup + "/" + RAMP_STEP_NAMES[i];
    // Try alternate group paths (e.g., flat ↔ /Opaque) under both the
    // current and legacy step naming.
    const candidates = [];
    for (const g of alternateGroups) {
      candidates.push(g + "/" + RAMP_STEP_NAMES[i]);
      candidates.push(g + "/" + LEGACY_RAMP_STEP_NAMES[i]);
    }
    // Also handle: same group, but legacy step name (e.g., user previously
    // generated under desiredGroup with the old "00" naming).
    candidates.push(desiredGroup + "/" + LEGACY_RAMP_STEP_NAMES[i]);
    for (const oldName of candidates) {
      if (migrateVariableName(existingByName, oldName, target)) break;
    }
  }
}

async function generateRamp({ collectionId, prefix, lightHex, darkHex, opacityRamp, outerSaturationBoost, lightIntensity, darkIntensity, silent }) {
  const collection = await figma.variables.getVariableCollectionByIdAsync(collectionId);
  if (!collection) {
    figma.notify("Collection not found", { error: true });
    return { created: 0, overwritten: 0 };
  }
  const existingByName = new Map();
  for (const id of collection.variableIds) {
    const v = await figma.variables.getVariableByIdAsync(id);
    if (v && v.resolvedType === "COLOR") existingByName.set(v.name, v);
  }
  const modeId = collection.defaultModeId;
  let created = 0;
  let overwritten = 0;

  // Group structure:
  //   Opacity OFF → variables sit flat at <prefix>/<step>
  //   Opacity ON  → split into <prefix>/Opaque/<step> and <prefix>/Opacity/<step>
  const opaqueGroup = opacityRamp ? prefix + "/Opaque" : prefix;
  const opacityGroup = prefix + "/Opacity";

  // Migrate any pre-existing variables from prior layouts into the desired
  // layout via rename. This preserves variable IDs (and therefore all
  // consuming aliases) when switching between flat ↔ nested or between the
  // legacy "00".."11" step names and the new "000".."1000" names.
  const opaqueAlternates = opacityRamp
    ? [prefix]                  // flat → /Opaque
    : [prefix + "/Opaque"];     // /Opaque → flat
  migrateRampGroup(existingByName, prefix, opaqueGroup, opaqueAlternates);
  if (opacityRamp) {
    // Legacy opacity group was "<prefix>-Opacity"; new is "<prefix>/Opacity".
    migrateRampGroup(existingByName, prefix, opacityGroup, [prefix + "-Opacity"]);
  }

  // Generate Dark first so its variables are older in the panel; Light goes
  // second so step 000 ends up newest = at the top of the list.
  if (darkHex) {
    const r = await generateRampSection({
      baseHex: darkHex, mode: "dark", collection, modeId,
      prefix: opaqueGroup, existingByName,
      intensity: darkIntensity,
      outerSaturationBoost: outerSaturationBoost,
    });
    created += r.created;
    overwritten += r.overwritten;
  }
  if (lightHex) {
    const r = await generateRampSection({
      baseHex: lightHex, mode: "light", collection, modeId,
      prefix: opaqueGroup, existingByName,
      intensity: lightIntensity,
      outerSaturationBoost: outerSaturationBoost,
    });
    created += r.created;
    overwritten += r.overwritten;
  }

  if (opacityRamp) {
    if (!lightHex && !darkHex) {
      figma.notify("No base color provided for opacity ramp", { error: true });
    } else {
      if (darkHex) {
        const r = await generateOpacitySection({
          baseHex: darkHex,
          opacities: rampOpacityArray("dark", darkIntensity),
          indexBase: 6,
          collection, modeId, opacityPrefix: opacityGroup, existingByName,
          outerSaturationBoost: outerSaturationBoost,
        });
        created += r.created;
        overwritten += r.overwritten;
      }
      if (lightHex) {
        const r = await generateOpacitySection({
          baseHex: lightHex,
          opacities: rampOpacityArray("light", lightIntensity),
          indexBase: 0,
          collection, modeId, opacityPrefix: opacityGroup, existingByName,
          outerSaturationBoost: outerSaturationBoost,
        });
        created += r.created;
        overwritten += r.overwritten;
      }
    }
  }

  if (!silent) figma.notify("Generated " + (created + overwritten) + " ramp variables");
  return { created: created, overwritten: overwritten };
}

// Walk the structure produced by buildPaletteFrame() and return the
// per-color light/dark hex pairs. Returns { items, error }.
//   items: [{ prefix, lightHex?, darkHex? }, ...]
// Source of truth for the structure: buildPaletteFrame (above) — root frame
// contains one section per mode, each section has a "Swatches" grid, each
// grid child is a swatch frame whose first descendant rectangle holds the
// fill color. Mode is identified by case-insensitive substring "light"/"dark"
// in the section frame's name.
function paintToHex(paint) {
  if (!paint || paint.type !== "SOLID" || !paint.color) return null;
  return rgbToHex({ r: paint.color.r, g: paint.color.g, b: paint.color.b });
}
function findFirstRectFill(node) {
  // Depth-first search for the first RECTANGLE with a SOLID fill.
  if (node.type === "RECTANGLE" && node.fills && node.fills.length) {
    const hex = paintToHex(node.fills[0]);
    if (hex) return hex;
  }
  if ("children" in node) {
    for (const child of node.children) {
      const hex = findFirstRectFill(child);
      if (hex) return hex;
    }
  }
  return null;
}
function detectModeFromName(name) {
  const n = (name || "").toLowerCase();
  if (n.indexOf("light") >= 0) return "light";
  if (n.indexOf("dark") >= 0) return "dark";
  return null;
}
function readBatchPalette() {
  const sel = figma.currentPage.selection;
  // Accept either: (a) a single root palette frame selected, or (b) a single
  // mode section selected (in which case we treat it as light by default).
  // Reject anything else.
  if (!sel.length) {
    return { items: [], error: "Select a Color Palette frame on the canvas first" };
  }
  if (sel.length > 1) {
    return { items: [], error: "Select a single Color Palette frame" };
  }
  const root = sel[0];
  if (!("children" in root)) {
    return { items: [], error: "Selected node is not a frame" };
  }
  // Identify mode sections among the root's children.
  const sections = []; // { mode, node }
  for (const child of root.children) {
    if (!("children" in child)) continue;
    const mode = detectModeFromName(child.name);
    if (mode) sections.push({ mode, node: child });
  }
  if (!sections.length) {
    return { items: [], error: "No Light/Dark sections found in this frame" };
  }
  // Walk each section's swatches. Use a Map keyed by swatch name (= the ramp
  // prefix) so the same color in both modes merges into one item.
  const byPrefix = new Map();
  const order = []; // preserve canvas order, seeded by the first section we see
  for (const { mode, node } of sections) {
    // Find the "Swatches" frame, or fall back to walking the section directly.
    let swatchesContainer = null;
    if ("children" in node) {
      for (const c of node.children) {
        if (c.name === "Swatches" && "children" in c) { swatchesContainer = c; break; }
      }
    }
    const swatchFrames = swatchesContainer ? swatchesContainer.children : node.children;
    for (const sw of swatchFrames) {
      if (!("children" in sw)) continue;
      const prefix = sw.name;
      if (!prefix) continue;
      const hex = findFirstRectFill(sw);
      if (!hex) continue;
      let entry = byPrefix.get(prefix);
      if (!entry) {
        entry = { prefix: prefix };
        byPrefix.set(prefix, entry);
        order.push(prefix);
      }
      if (mode === "light") entry.lightHex = hex;
      else if (mode === "dark") entry.darkHex = hex;
    }
  }
  const items = order.map((p) => byPrefix.get(p));
  if (!items.length) {
    return { items: [], error: "No swatches found inside the palette sections" };
  }
  return { items: items };
}

figma.ui.onmessage = async (msg) => {
  try {
    if (msg.type === "load") {
      const collections = await loadCollections();
      const settings = (await figma.clientStorage.getAsync(SETTINGS_KEY)) || null;
      figma.ui.postMessage({ type: "collections", collections, settings });
    } else if (msg.type === "save_settings") {
      await figma.clientStorage.setAsync(SETTINGS_KEY, msg.settings || {});
    } else if (msg.type === "create") {
      // Note: do NOT write to clientStorage here. The UI's saveSettings flow
      // already persists every input change via the "save_settings" message;
      // a write here would clobber unrelated fields (ramp/batch settings,
      // bindAlias / splitByGroup / singleRow toggles) with a sparse object.
      const result = await createPalette(msg.payload);
      figma.notify(result.count > 1 ? "Created " + result.count + " palettes" : "Palette created: " + result.name);
      figma.ui.postMessage({ type: "created", result });
    } else if (msg.type === "update_from_selection") {
      const result = await updateVariablesFromSelection({
        includeLight: msg.includeLight !== false,
        includeDark: msg.includeDark !== false,
      });
      figma.ui.postMessage({ type: "update_result", result });
    } else if (msg.type === "connect_bindings") {
      const result = await connectBindings();
      figma.ui.postMessage({ type: "bindings_result", result });
    } else if (msg.type === "disconnect_bindings") {
      const result = await disconnectBindings();
      figma.ui.postMessage({ type: "bindings_result", result });
    } else if (msg.type === "reconnect_bindings") {
      const result = await reconnectBrokenBindings(msg);
      figma.ui.postMessage({ type: "reconnect_result", result });
    } else if (msg.type === "sort_group") {
      const result = await sortGroupAlphabetical(msg);
      const collections = await loadCollections();
      figma.ui.postMessage({ type: "sort_result", result, collections });
    } else if (msg.type === "pick_from_selection") {
      const hex = await pickColorFromSelection();
      figma.ui.postMessage({ type: "pick_result", target: msg.target, hex: hex });
    } else if (msg.type === "generate_ramp") {
      const result = await generateRamp(msg);
      const collections = await loadCollections();
      figma.ui.postMessage({ type: "ramp_result", result, collections });
    } else if (msg.type === "read_batch_palette") {
      const result = readBatchPalette();
      figma.ui.postMessage({ type: "batch_palette_result", items: result.items, error: result.error || null });
    } else if (msg.type === "generate_batch_ramps") {
      // Loop generateRamp() across every detected color, suppressing the
      // per-call notify (silent: true). Roll up totals and post a single
      // summary at the end. Reload collections once so the UI's collection
      // dropdowns reflect everything that landed.
      const items = msg.items || [];
      let created = 0;
      let overwritten = 0;
      let processed = 0;
      for (const item of items) {
        if (!item || !item.prefix) continue;
        if (!item.lightHex && !item.darkHex) continue;
        const r = await generateRamp({
          collectionId: msg.collectionId,
          prefix: item.prefix,
          lightHex: item.lightHex || null,
          darkHex: item.darkHex || null,
          opacityRamp: !!msg.opacityRamp,
          outerSaturationBoost: msg.outerSaturationBoost || 0,
          lightIntensity: msg.lightIntensity,
          darkIntensity: msg.darkIntensity,
          silent: true,
        });
        created += r.created;
        overwritten += r.overwritten;
        processed++;
      }
      figma.notify("Batch generated " + (created + overwritten) + " variables across " + processed + " colors");
      const collections = await loadCollections();
      figma.ui.postMessage({
        type: "batch_ramp_result",
        processed: processed,
        total: items.length,
        created: created,
        overwritten: overwritten,
        collections: collections,
      });
    } else if (msg.type === "close") {
      figma.closePlugin();
    }
  } catch (e) {
    figma.notify("Error: " + (e.message || e), { error: true });
    figma.ui.postMessage({ type: "error", message: String(e.message || e) });
  }
};
