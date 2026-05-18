import { resolveType } from "./xsdParser";

function isBlank(value) {
  return value == null || value === "";
}

export function countForElement(path, element, counts) {
  if (element?.maxOccurs === 1) {
    return 1;
  }
  if (counts?.[path] != null) {
    return counts[path];
  }
  return Math.max(element?.minOccurs || 0, 1);
}

export function maxOccursValue(element) {
  if (!element || element.maxOccurs == null || element.maxOccurs === 1) {
    return 1;
  }
  if (element.maxOccurs === "unbounded") {
    return Number.POSITIVE_INFINITY;
  }
  return Number(element.maxOccurs) || 1;
}

export function hasValueInSubtree(values, path) {
  return Object.entries(values || {}).some(([key, value]) => {
    if (isBlank(value)) return false;
    return key === path || key.startsWith(`${path}.`) || key.startsWith(`${path}[`) || key.startsWith(`${path}@`);
  });
}

export function toXmlPath(path) {
  return String(path || "")
    .replace(/\.(\w+)/g, "/$1")
    .replace(/\[(\d+)\]/g, "[$1]");
}

export function typeName(typeInfo) {
  return typeInfo?.name || typeInfo?.base || "xs:string";
}

export function inferControl(typeInfo) {
  const name = typeName(typeInfo);
  if (/dateTime/i.test(name)) return "datetime-local";
  if (/date/i.test(name)) return "date";
  if (/time/i.test(name)) return "time";
  if (/amount|decimal|number|rate|integer|numeric/i.test(name)) return "number";
  return "text";
}

export function summarizeConstraints(typeInfo) {
  if (!typeInfo) return [];
  const lines = [];
  if (typeInfo.minLength != null) lines.push(`Min length: ${typeInfo.minLength}`);
  if (typeInfo.maxLength != null) lines.push(`Max length: ${typeInfo.maxLength}`);
  if (typeInfo.pattern) lines.push(`Pattern: ${typeInfo.pattern}`);
  if (typeInfo.totalDigits != null) lines.push(`Total digits: ${typeInfo.totalDigits}`);
  if (typeInfo.fractionDigits != null) lines.push(`Fraction digits: ${typeInfo.fractionDigits}`);
  if (typeInfo.minInclusive != null) lines.push(`Minimum: ${typeInfo.minInclusive}`);
  if (typeInfo.maxInclusive != null) lines.push(`Maximum: ${typeInfo.maxInclusive}`);
  if (typeInfo.enumerations?.length) {
    lines.push(`Allowed values: ${typeInfo.enumerations.map((item) => item.value).join(", ")}`);
  }
  return lines;
}

function makeIssue({ tab, path, label, message, value = "", severity = "E", level = "error" }) {
  return { tab, path: toXmlPath(path), fieldPath: path, label, message, value, severity, level };
}

function bicIssue(tab, path, label, value) {
  return makeIssue({
    tab,
    path,
    label,
    value,
    message: "Institution must be 8 or 11 characters",
  });
}

function isBicField(path, typeInfo) {
  const last = String(path).split(".").pop()?.replace(/\[\d+\]/g, "") || "";
  const name = typeName(typeInfo);
  return /^(AnyBIC|BICFI)$/i.test(last) || /BIC/i.test(name);
}

function validateDateValue(value, mode) {
  if (mode === "date") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    return !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
  }
  if (mode === "datetime-local") {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return false;
    return !Number.isNaN(Date.parse(value));
  }
  if (mode === "time") {
    return /^\d{2}:\d{2}(:\d{2})?$/.test(value);
  }
  return true;
}

export function validateSimpleValue({ value, typeInfo, label, path, tab }) {
  const issues = [];
  if (isBlank(value)) {
    return issues;
  }

  const text = String(value).trim();
  const control = inferControl(typeInfo);

  if (isBicField(path, typeInfo)) {
    if (!/^[A-Z0-9]{8}([A-Z0-9]{3})?$/.test(text)) {
      issues.push(bicIssue(tab, path, label, text));
    }
  }

  if (typeInfo?.enumerations?.length && !typeInfo.enumerations.some((item) => item.value === text)) {
    issues.push(makeIssue({
      tab,
      path,
      label,
      value: text,
      message: `Value must be one of: ${typeInfo.enumerations.map((item) => item.value).join(", ")}`,
    }));
  }

  if (typeInfo?.minLength != null && text.length < typeInfo.minLength) {
    issues.push(makeIssue({
      tab,
      path,
      label,
      value: text,
      message: `Length ${text.length} is below minimum ${typeInfo.minLength}`,
    }));
  }

  if (typeInfo?.maxLength != null && text.length > typeInfo.maxLength) {
    issues.push(makeIssue({
      tab,
      path,
      label,
      value: text,
      message: `Length ${text.length} exceeds maximum ${typeInfo.maxLength}`,
    }));
  }

  if (typeInfo?.pattern) {
    try {
      const regex = new RegExp(`^${typeInfo.pattern}$`);
      if (!regex.test(text)) {
        issues.push(makeIssue({
          tab,
          path,
          label,
          value: text,
          message: `Value does not match the required format`,
        }));
      }
    } catch {}
  }

  if (control === "number") {
    const numeric = Number(text);
    if (Number.isNaN(numeric)) {
      issues.push(makeIssue({
        tab,
        path,
        label,
        value: text,
        message: "Value must be numeric",
      }));
    } else {
      if (typeInfo?.minInclusive != null && numeric < Number(typeInfo.minInclusive)) {
        issues.push(makeIssue({
          tab,
          path,
          label,
          value: text,
          message: `Value must be at least ${typeInfo.minInclusive}`,
        }));
      }
      if (typeInfo?.maxInclusive != null && numeric > Number(typeInfo.maxInclusive)) {
        issues.push(makeIssue({
          tab,
          path,
          label,
          value: text,
          message: `Value must be at most ${typeInfo.maxInclusive}`,
        }));
      }
    }

    if (typeInfo?.totalDigits != null) {
      const digits = text.replace(/[^0-9]/g, "").length;
      if (digits > typeInfo.totalDigits) {
        issues.push(makeIssue({
          tab,
          path,
          label,
          value: text,
          message: `Digits ${digits} exceed maximum ${typeInfo.totalDigits}`,
        }));
      }
    }

    if (typeInfo?.fractionDigits != null && text.includes(".")) {
      const decimals = text.split(".")[1]?.length || 0;
      if (decimals > typeInfo.fractionDigits) {
        issues.push(makeIssue({
          tab,
          path,
          label,
          value: text,
          message: `Decimal places ${decimals} exceed maximum ${typeInfo.fractionDigits}`,
        }));
      }
    }
  }

  if ((control === "date" || control === "datetime-local" || control === "time") && !validateDateValue(text, control)) {
    issues.push(makeIssue({
      tab,
      path,
      label,
      value: text,
      message: control === "date"
        ? "Value must be a valid date"
        : control === "datetime-local"
          ? "Value must be a valid date and time"
          : "Value must be a valid time",
    }));
  }

  return issues;
}

export function buildFieldHelp({ label, path, typeInfo, required, doc }) {
  const lines = [];
  if (doc) lines.push(doc);
  lines.push(`Field: ${label}`);
  lines.push(`XML path: ${toXmlPath(path)}`);
  lines.push(`Data type: ${typeName(typeInfo)}`);
  lines.push(required ? "Required" : "Optional");
  return [...lines, ...summarizeConstraints(typeInfo)];
}

export function validateParticleTree({
  schema,
  particle,
  path,
  formState,
  tab,
  displayLabel,
  issues,
}) {
  if (!particle) return;

  if (particle.kind === "sequence") {
    for (const child of particle.children || []) {
      validateParticleTree({ schema, particle: child, path, formState, tab, displayLabel, issues });
    }
    return;
  }

  if (particle.kind === "choice") {
    const options = (particle.children || []).filter((child) => child.kind === "element");
    const choiceKey = `${path}.__choice`;
    const selected = formState.choices?.[choiceKey] || options[0]?.name || "";
    const active = options.find((option) => hasValueInSubtree(formState.values, `${path}.${option.name}`));
    const chosen = options.find((option) => option.name === selected) || active || null;

    if (particle.minOccurs > 0 && !active && !chosen) {
      issues.push(makeIssue({
        tab,
        path,
        label: displayLabel(path.split(".").pop() || "Choice"),
        message: "One option must be selected",
      }));
      return;
    }

    if (chosen && (particle.minOccurs > 0 || active || hasValueInSubtree(formState.values, `${path}.${chosen.name}`))) {
      validateParticleTree({ schema, particle: chosen, path, formState, tab, displayLabel, issues });
    }
    return;
  }

  if (particle.kind !== "element") return;

  const fullPath = `${path}.${particle.name}`;
  const label = displayLabel(particle.name);
  const typeInfo = particle.inlineComplexType || particle.inlineSimpleType || resolveType(schema, particle.type);
  const repeatable = particle.maxOccurs !== 1;
  const count = countForElement(fullPath, particle, formState.counts);
  const max = maxOccursValue(particle);
  const min = particle.minOccurs || 0;

  if (repeatable) {
    if (count < min) {
      issues.push(makeIssue({
        tab,
        path: fullPath,
        label,
        value: count,
        message: `At least ${min} occurrence${min === 1 ? "" : "s"} required`,
      }));
    }
    if (Number.isFinite(max) && count > max) {
      issues.push(makeIssue({
        tab,
        path: fullPath,
        label,
        value: count,
        message: `No more than ${max} occurrence${max === 1 ? "" : "s"} allowed`,
      }));
    }
  }

  for (let index = 0; index < count; index += 1) {
    const resolvedPath = repeatable ? `${fullPath}[${index}]` : fullPath;

    if (!typeInfo || typeInfo.kind === "simple" || typeInfo.kind === "builtin" || typeInfo.model === "simpleContent") {
      const value = formState.values?.[resolvedPath];
      if (min > 0 && isBlank(value)) {
        issues.push(makeIssue({
          tab,
          path: resolvedPath,
          label,
          value,
          message: "Mandatory value is missing",
        }));
      } else {
        issues.push(...validateSimpleValue({ value, typeInfo, label, path: resolvedPath, tab }));
      }
      continue;
    }

    const hasChildren = hasValueInSubtree(formState.values, resolvedPath);
    if (!hasChildren && min === 0) {
      continue;
    }

    for (const child of typeInfo.children || []) {
      validateParticleTree({
        schema,
        particle: child,
        path: resolvedPath,
        formState,
        tab,
        displayLabel,
        issues,
      });
    }
  }
}
