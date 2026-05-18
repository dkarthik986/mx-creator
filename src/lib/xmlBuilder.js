import { resolveType } from "./xsdParser";

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function countFor(path, element, counts) {
  if (element.maxOccurs === 1) {
    return 1;
  }
  if (counts[path] != null) {
    return counts[path];
  }
  return Math.max(element.minOccurs || 0, 1);
}

function renderSimpleValue(path, values, typeInfo, indent) {
  const value = values[path];
  if (!value && value !== 0) {
    return "";
  }

  const attrs = [];
  if (typeInfo?.model === "simpleContent") {
    for (const attribute of typeInfo.attributes || []) {
      const attrValue = values[`${path}@${attribute.name}`];
      if (attrValue) {
        attrs.push(` ${attribute.name}="${escapeXml(attrValue)}"`);
      }
    }
  }

  return `${indent}<${path.split(".").pop()}${attrs.join("")}>${escapeXml(value)}</${path.split(".").pop()}>\n`;
}

function buildElement(schema, element, path, state, indent) {
  const typeInfo = element.inlineComplexType || element.inlineSimpleType || resolveType(schema, element.type);
  const counts = countFor(path, element, state.counts);
  let xml = "";

  for (let index = 0; index < counts; index += 1) {
    const indexedPath = element.maxOccurs === 1 ? path : `${path}[${index}]`;
    const tagName = element.name;

    if (!typeInfo || typeInfo.kind === "simple" || typeInfo.kind === "builtin") {
      const value = state.values[indexedPath];
      if (!value && element.minOccurs === 0) {
        continue;
      }
      if (!value && element.minOccurs > 0) {
        xml += `${indent}<${tagName}></${tagName}>\n`;
        continue;
      }
      xml += `${indent}<${tagName}>${escapeXml(value || "")}</${tagName}>\n`;
      continue;
    }

    if (typeInfo.model === "simpleContent") {
      const rendered = renderSimpleValue(indexedPath, state.values, typeInfo, indent);
      if (rendered || element.minOccurs > 0) {
        xml += rendered || `${indent}<${tagName}></${tagName}>\n`;
      }
      continue;
    }

    const body = buildChildren(schema, typeInfo, indexedPath, state, `${indent}  `);
    if (!body && element.minOccurs === 0) {
      continue;
    }
    xml += `${indent}<${tagName}>\n${body}${indent}</${tagName}>\n`;
  }

  return xml;
}

function buildParticle(schema, particle, path, state, indent) {
  if (!particle) {
    return "";
  }

  if (particle.kind === "element") {
    return buildElement(schema, particle, `${path}.${particle.name}`, state, indent);
  }

  if (particle.kind === "sequence") {
    return particle.children.map((child) => buildParticle(schema, child, path, state, indent)).join("");
  }

  if (particle.kind === "choice") {
    const options = particle.children.filter((child) => child.kind === "element");
    const choiceKey = `${path}.__choice`;
    const selected = state.choices[choiceKey] || options[0]?.name;
    const chosen = options.find((option) => option.name === selected) || options[0];
    return chosen ? buildParticle(schema, chosen, path, state, indent) : "";
  }

  return "";
}

function buildChildren(schema, complexType, path, state, indent) {
  if (!complexType?.children?.length) {
    return "";
  }
  return complexType.children.map((child) => buildParticle(schema, child, path, state, indent)).join("");
}

export function buildXmlRoot(schema, state, namespace, includeDeclaration = true) {
  if (!schema?.root) {
    return "";
  }

  const root = schema.root;
  const typeInfo = root.inlineComplexType || resolveType(schema, root.type);
  const content = buildChildren(schema, typeInfo, root.name, state, "  ");

  return [
    includeDeclaration ? '<?xml version="1.0" encoding="UTF-8"?>' : "",
    `<${root.name} xmlns="${namespace || schema.namespace}">`,
    content.trimEnd(),
    `</${root.name}>`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildXmlDocument(schema, state, spec) {
  return buildXmlRoot(schema, state, spec?.definition?.namespace || schema?.namespace, true);
}
