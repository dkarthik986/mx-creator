function localName(node) {
  return node?.localName || "";
}

function textContent(node, source) {
  return [...node.children]
    .filter((child) => localName(child) === "documentation" && (!source || child.getAttribute("source") === source))
    .map((child) => child.textContent.trim())
    .join("\n")
    .trim();
}

function parseSimpleType(node) {
  const restriction = [...node.children].find((child) => localName(child) === "restriction");
  const simpleType = {
    name: node.getAttribute("name") || null,
    kind: "simple",
    doc: textContent(node, "Definition") || textContent(node, "Name"),
    base: restriction?.getAttribute("base") || "xs:string",
    enumerations: [],
    pattern: null,
    maxLength: null,
    minLength: null,
    totalDigits: null,
    fractionDigits: null,
    minInclusive: null,
    maxInclusive: null,
    minExclusive: null,
    maxExclusive: null,
  };

  if (!restriction) {
    return simpleType;
  }

  for (const child of restriction.children) {
    const tag = localName(child);
    if (tag === "enumeration") {
      simpleType.enumerations.push({
        value: child.getAttribute("value") || "",
        label: textContent(child, "Name") || child.getAttribute("value") || "",
        doc: textContent(child, "Definition"),
      });
    } else if (tag === "pattern") {
      simpleType.pattern = child.getAttribute("value");
    } else if (tag === "maxLength") {
      simpleType.maxLength = Number(child.getAttribute("value"));
    } else if (tag === "minLength") {
      simpleType.minLength = Number(child.getAttribute("value"));
    } else if (tag === "totalDigits") {
      simpleType.totalDigits = Number(child.getAttribute("value"));
    } else if (tag === "fractionDigits") {
      simpleType.fractionDigits = Number(child.getAttribute("value"));
    } else if (tag === "minInclusive") {
      simpleType.minInclusive = child.getAttribute("value");
    } else if (tag === "maxInclusive") {
      simpleType.maxInclusive = child.getAttribute("value");
    } else if (tag === "minExclusive") {
      simpleType.minExclusive = child.getAttribute("value");
    } else if (tag === "maxExclusive") {
      simpleType.maxExclusive = child.getAttribute("value");
    }
  }

  return simpleType;
}

function parseAttribute(node) {
  return {
    name: node.getAttribute("name") || "",
    type: node.getAttribute("type") || "xs:string",
    use: node.getAttribute("use") || "optional",
    doc: textContent(node, "Definition") || textContent(node, "Name"),
  };
}

function parseElement(node) {
  const inlineComplexType = [...node.children].find((child) => localName(child) === "complexType");
  const inlineSimpleType = [...node.children].find((child) => localName(child) === "simpleType");

  return {
    kind: "element",
    name: node.getAttribute("name") || "",
    type: node.getAttribute("type") || null,
    minOccurs: Number(node.getAttribute("minOccurs") || "1"),
    maxOccurs: node.getAttribute("maxOccurs") === "unbounded" ? "unbounded" : Number(node.getAttribute("maxOccurs") || "1"),
    doc: textContent(node, "Definition") || textContent(node, "Name"),
    inlineComplexType: inlineComplexType ? parseComplexType(inlineComplexType) : null,
    inlineSimpleType: inlineSimpleType ? parseSimpleType(inlineSimpleType) : null,
  };
}

function parseParticle(node) {
  const tag = localName(node);

  if (tag === "element") {
    return parseElement(node);
  }

  if (tag === "sequence" || tag === "choice") {
    return {
      kind: tag,
      minOccurs: Number(node.getAttribute("minOccurs") || "1"),
      maxOccurs: node.getAttribute("maxOccurs") === "unbounded" ? "unbounded" : Number(node.getAttribute("maxOccurs") || "1"),
      children: [...node.children]
        .filter((child) => ["element", "sequence", "choice"].includes(localName(child)))
        .map(parseParticle),
    };
  }

  return null;
}

export function parseComplexType(node) {
  const simpleContent = [...node.children].find((child) => localName(child) === "simpleContent");
  const sequence = [...node.children].find((child) => localName(child) === "sequence");
  const choice = [...node.children].find((child) => localName(child) === "choice");
  const attributes = [...node.children].filter((child) => localName(child) === "attribute").map(parseAttribute);

  if (simpleContent) {
    const extension = [...simpleContent.children].find((child) => localName(child) === "extension");
    return {
      name: node.getAttribute("name") || null,
      kind: "complex",
      model: "simpleContent",
      doc: textContent(node, "Definition") || textContent(node, "Name"),
      base: extension?.getAttribute("base") || "xs:string",
      attributes: extension
        ? [...extension.children].filter((child) => localName(child) === "attribute").map(parseAttribute)
        : [],
      children: [],
    };
  }

  return {
    name: node.getAttribute("name") || null,
    kind: "complex",
    model: choice ? "choice" : sequence ? "sequence" : "empty",
    doc: textContent(node, "Definition") || textContent(node, "Name"),
    attributes,
    children: (choice || sequence)
      ? [...(choice || sequence).children]
          .filter((child) => ["element", "sequence", "choice"].includes(localName(child)))
          .map(parseParticle)
      : [],
  };
}

export function parseXsdSchema(xsdText) {
  const doc = new DOMParser().parseFromString(xsdText, "application/xml");
  const schemaNode = doc.documentElement;
  const topLevelChildren = [...schemaNode.children];

  const elements = new Map();
  const complexTypes = new Map();
  const simpleTypes = new Map();

  for (const child of topLevelChildren) {
    const tag = localName(child);
    if (tag === "element") {
      const parsed = parseElement(child);
      elements.set(parsed.name, parsed);
    } else if (tag === "complexType") {
      const parsed = parseComplexType(child);
      complexTypes.set(parsed.name, parsed);
    } else if (tag === "simpleType") {
      const parsed = parseSimpleType(child);
      simpleTypes.set(parsed.name, parsed);
    }
  }

  return {
    namespace: schemaNode.getAttribute("targetNamespace") || "",
    elements,
    complexTypes,
    simpleTypes,
    root: elements.get("Document") || [...elements.values()][0] || null,
  };
}

export function resolveType(schema, typeName) {
  if (!typeName) {
    return null;
  }
  if (schema.complexTypes.has(typeName)) {
    return schema.complexTypes.get(typeName);
  }
  if (schema.simpleTypes.has(typeName)) {
    return schema.simpleTypes.get(typeName);
  }
  return {
    kind: "builtin",
    name: typeName,
  };
}
