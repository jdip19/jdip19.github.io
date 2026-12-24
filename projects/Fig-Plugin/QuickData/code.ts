/// <reference types="@figma/plugin-typings" />

// Show UI with dimensions
figma.showUI(__html__, { width: 600, height: 500 });

const syncSelectionInfoToUI = () => {
  const selection = figma.currentPage.selection;
  const names = selection.map((node) => node.name);
  const types = selection.map((node) => node.type);

  figma.ui.postMessage({
    type: "selection-info",
    names,
    types,
  });
};

const getMatchKey = (value: string) => {
  const trimmedValue = value.trim();
  return trimmedValue.startsWith("#") ? trimmedValue : `#${trimmedValue}`;
};

// In-memory cache for images during a single sync operation
const imageCache: Map<string, any> = new Map();

const extractImageUrl = (value: string): string | null => {
  if (!value) return null;
  const trimmed = String(value).trim();

  // Markdown style link: [text](url) or direct markdown link where url is in parentheses
  const mdMatch = trimmed.match(/\((https?:\/\/[^)]+)\)/i);
  if (mdMatch && mdMatch[1]) {
    return mdMatch[1].trim();
  }

  // Plain URL maybe wrapped in <>
  const angleMatch = trimmed.match(/<?(https?:\/\/[^>\s]+)>?/i);
  if (angleMatch && angleMatch[1]) {
    return angleMatch[1].trim();
  }

  return null;
};

const getImageUrl = (value: string) =>
  extractImageUrl(value) ?? (value.startsWith("http") ? value : null);

const fetchAndCreateImage = async (url: string) => {
  if (imageCache.has(url)) return imageCache.get(url);

  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to fetch image: ${response.status} ${response.statusText}`);

  const contentType = ((response as any).headers?.get?.("content-type") || "").toLowerCase();
  if (!contentType.startsWith("image/") && !contentType.includes("svg")) {
    throw new Error(`URL did not return an image content-type: ${contentType}`);
  }

  const arrayBuffer = await response.arrayBuffer();
  const img = figma.createImage(new Uint8Array(arrayBuffer));
  imageCache.set(url, img);
  return img;
};

const applyImageToLayer = (layer: SceneNode, image: any) => {
  try {
    const fills = JSON.parse(JSON.stringify((layer as any).fills || []));
    fills[0] = {
      type: "IMAGE",
      scaleMode: "FILL",
      imageHash: image.hash,
      visible: true,
      opacity: 1,
    } as Paint;
    (layer as any).fills = fills;
    return true;
  } catch (err) {
    console.error("applyImageToLayer error", err);
    return false;
  }
};

syncSelectionInfoToUI();

// Load saved URL when plugin starts
figma.clientStorage.getAsync("lastSheetUrl").then((savedUrl) => {
  if (savedUrl) {
    figma.ui.postMessage({
      type: "load-url",
      url: savedUrl,
    });
  }
});

const getLayerPanelOrder = (): Map<SceneNode, number> => {
  const layerOrder = new Map<SceneNode, number>();
  let order = 0;

  const visit = (nodes: readonly SceneNode[]) => {
    for (const node of nodes) {
      layerOrder.set(node, order++);
      if ("children" in node) {
        visit(node.children);
      }
    }
  };

  visit(figma.currentPage.children);
  return layerOrder;
};

const syncSelectedLayersToHeader = (headerName: string) => {
  const trimmedHeader = String(headerName ?? "").trim();
  if (!trimmedHeader) {
    figma.notify("Invalid column header");
    return;
  }

  const selection = figma.currentPage.selection;
  if (selection.length === 0) {
    figma.notify("Please select at least one layer to rename.");
    return;
  }

  const newName = getMatchKey(trimmedHeader);
  for (const layer of selection) {
    layer.name = newName;
  }

  figma.notify(
    `Renamed ${selection.length} selected layer${
      selection.length > 1 ? "s" : ""
    } to ${newName}`,
    { timeout: 3000 },
  );
};

// Handle messages from the UI
figma.ui.onmessage = async (msg: any) => {
  if (msg.type === "update-layers") {
    const { data } = msg;

    // Save the URL
    if (msg.sheetUrl) {
      try {
        await figma.clientStorage.setAsync("lastSheetUrl", msg.sheetUrl);
      } catch (error) {
        console.error("Error saving sheet URL:", error);
      }
    }

    if (!data || data.length < 2) {
      figma.notify("No data found in the sheet");
      figma.ui.postMessage({ type: "sync-finished" });
      return;
    }

    const layerPanelOrder = getLayerPanelOrder();
    const selection = figma.currentPage.selection
      .slice()
      .sort(
        (a, b) =>
          (layerPanelOrder.get(a) ?? Number.MAX_SAFE_INTEGER) -
          (layerPanelOrder.get(b) ?? Number.MAX_SAFE_INTEGER),
      );

    if (selection.length === 0) {
      figma.notify("Please select at least one layer. 😊");
      figma.ui.postMessage({ type: "sync-finished" });
      return;
    }

    try {
      // Clean and process the data
      const cleanData = data.map((row: any[]) =>
        row.map((cell: any) =>
          cell !== null && cell !== undefined ? String(cell).trim() : "",
        ),
      );

      // Find the header row - first non-empty row
      let headerRowIndex = 0;
      for (let i = 0; i < cleanData.length; i++) {
        if (cleanData[i].some((cell: string) => cell !== "")) {
          headerRowIndex = i;
          break;
        }
      }

      // Get headers and create column mapping
      const headers = cleanData[headerRowIndex];
      const columnMap: { [key: string]: number } = {};
      headers.forEach((header: string, index: number) => {
        if (header && header.trim()) {
          const trimmedHeader = header.trim();
          const matchKey = getMatchKey(trimmedHeader);
          if (matchKey) {
            columnMap[matchKey] = index;
          }
        }
      });
      // Group selected layers by their matching column name
      const layerGroups: { [prefix: string]: SceneNode[] } = {};

      for (const layer of selection) {
        const layerName = layer.name;

        const cleanLayerName = getMatchKey(layerName);
        const matchingColumnKey = Object.keys(columnMap).find(
          (key) => key.toLowerCase() === cleanLayerName.toLowerCase(),
        );

        if (matchingColumnKey) {
          if (!layerGroups[matchingColumnKey]) {
            layerGroups[matchingColumnKey] = [];
          }

          layerGroups[matchingColumnKey].push(layer);
        }
      }

      const updates: Array<{ layer: SceneNode; value: string }> = [];
      const orderedPrefixes = Object.keys(columnMap);

      for (const prefix of orderedPrefixes) {
        const layers = layerGroups[prefix] || [];
        const columnIndex = columnMap[prefix];
        const values = cleanData
          .slice(headerRowIndex + 1)
          .map((row: string[]) => row[columnIndex])
          .filter(
            (value: string) =>
              value !== undefined &&
              value !== null &&
              value !== "" &&
              value !== "#N/A",
          );

        for (let i = 0; i < layers.length && i < values.length; i++) {
          updates.push({ layer: layers[i], value: values[i] });
        }
      }

      // Load each distinct text font once, concurrently, before updating layers.
      const textFonts = new Map<string, FontName>();
      for (const { layer } of updates) {
        if (layer.type === "TEXT") {
          const fontName = (layer as TextNode).fontName as FontName;
          textFonts.set(`${fontName.family}\u0000${fontName.style}`, fontName);
        }
      }

      const imageUrls = new Set<string>();
      for (const { layer, value } of updates) {
        if (layer.type !== "TEXT" && "fills" in layer) {
          const imageUrl = getImageUrl(value);
          if (imageUrl) imageUrls.add(imageUrl);
        }
      }

      figma.ui.postMessage({
        type: "sync-progress",
        message:
          textFonts.size || imageUrls.size
            ? "Loading fonts and images..."
            : "Syncing layers...",
      });

      const fontLoadErrors = new Map<string, unknown>();
      const imageLoadErrors = new Map<string, unknown>();
      await Promise.all([
        Promise.all(
          Array.from(textFonts.entries()).map(async ([fontKey, fontName]) => {
            try {
              await figma.loadFontAsync(fontName);
            } catch (error) {
              fontLoadErrors.set(fontKey, error);
            }
          }),
        ),
        Promise.all(
          Array.from(imageUrls).map(async (imageUrl) => {
            try {
              await fetchAndCreateImage(imageUrl);
            } catch (error) {
              imageLoadErrors.set(imageUrl, error);
            }
          }),
        ),
      ]);

      let updatedNameCount = 0;
      let textLayersCount = 0;
      let otherLayersCount = 0;
      let imageLayersCount = 0;
      const totalUpdates = updates.length;
      const progressInterval = Math.max(1, Math.ceil(totalUpdates / 20));

      for (let index = 0; index < updates.length; index++) {
        const { layer, value } = updates[index];
        const newName = String(value);
        layer.name = newName;
        updatedNameCount++;

        if (layer.type === "TEXT") {
          textLayersCount++;
          const fontName = (layer as TextNode).fontName as FontName;
          const fontKey = `${fontName.family}\u0000${fontName.style}`;
          if (!fontLoadErrors.has(fontKey)) {
            try {
              (layer as TextNode).characters = value;
            } catch (error) {
              console.error("Error updating text layer:", error);
              figma.notify(
                `Error updating text for layer "${newName}". Only name was updated.`,
              );
            }
          } else {
            figma.notify(
              `Error loading font for layer "${newName}". Only name was updated.`,
            );
          }
        } else if ("fills" in layer) {
          const potentialUrl = getImageUrl(value);

          if (potentialUrl) {
            try {
              if (imageLoadErrors.has(potentialUrl)) {
                throw imageLoadErrors.get(potentialUrl);
              }

              const img = await fetchAndCreateImage(potentialUrl);
              const applied = applyImageToLayer(layer, img);
              if (applied) {
                imageLayersCount++;
              } else {
                otherLayersCount++;
                figma.notify(`Cannot apply image to layer "${layer.name}": unsupported layer type or fills.`, { timeout: 3000 });
              }
            } catch (error) {
              console.error("Error loading image:", error);
              figma.notify(
                `Error loading image for layer "${layer.name}": ${error instanceof Error ? error.message : String(error)}`,
              );
              otherLayersCount++;
            }
          } else {
            otherLayersCount++;
          }
        }

        if ((index + 1) % progressInterval === 0 || index + 1 === totalUpdates) {
          figma.ui.postMessage({
            type: "sync-progress",
            message: `Syncing ${index + 1} / ${totalUpdates} layers...`,
          });
        }
      }

      if (updatedNameCount === 0) {
        figma.notify(
          "No layers were updated. Make sure layer names start with # matching column names 😕",
          { timeout: 3000 },
        );
      } else {
        let message = "";

        // Case 1: Only text layers
        if (
          textLayersCount > 0 &&
          otherLayersCount === 0 &&
          imageLayersCount === 0
        ) {
          message = `Tadaan 🥁 ${textLayersCount} Text layer${textLayersCount > 1 ? "s" : ""} updated (name & content)!`;
        }
        // Case 2: Only other layers
        else if (
          otherLayersCount > 0 &&
          textLayersCount === 0 &&
          imageLayersCount === 0
        ) {
          message = `Tadaan 🥁 ${otherLayersCount} Layer${otherLayersCount > 1 ? "s" : ""} renamed!`;
        }
        // Case 3: Only image layers
        else if (
          imageLayersCount > 0 &&
          textLayersCount === 0 &&
          otherLayersCount === 0
        ) {
          message = `Tadaan 🥁 ${imageLayersCount} Image layer${imageLayersCount > 1 ? "s" : ""} updated!`;
        }
        // Case 4: Mixed layers
        else {
          message = `Tadaan 🥁 ${updatedNameCount} layers updated:\n`;
          if (textLayersCount > 0) {
            message += `• ${textLayersCount} text layer${textLayersCount > 1 ? "s" : ""} (name & content)\n`;
          }
          if (imageLayersCount > 0) {
            message += `• ${imageLayersCount} image layer${imageLayersCount > 1 ? "s" : ""} (name & image)\n`;
          }
          if (otherLayersCount > 0) {
            message += `• ${otherLayersCount} other layer${otherLayersCount > 1 ? "s" : ""} (name only)`;
          }
        }

        figma.notify(message, { timeout: 4000 });
      }
    } catch (error) {
      console.error("Error:", error);
      figma.notify(
        `Error updating layers: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    figma.ui.postMessage({ type: "sync-finished" });
  } else if (msg.type === "sync-header") {
    syncSelectedLayersToHeader(msg.header);
  } else if (msg.type === "close") {
    figma.closePlugin();
  }
};

// Update selection info in UI
figma.on("selectionchange", () => {
  syncSelectionInfoToUI();
});
