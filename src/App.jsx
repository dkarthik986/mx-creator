import { useEffect, useMemo, useState } from "react";
import { loadSpecIndex, loadTextAsset } from "./lib/specLoader";
import { parseXsdSchema, resolveType } from "./lib/xsdParser";
import { buildXmlDocument, buildXmlRoot } from "./lib/xmlBuilder";
import {
  buildFieldHelp,
  countForElement,
  hasValueInSubtree,
  inferControl,
  maxOccursValue,
  toXmlPath,
  validateParticleTree,
} from "./lib/mxValidator";
import nxdLogo from "./assets/nxd-logo.svg";
import mxLabels from "../ampdb.mx-lable.json";

const NAV = [
  { id: "apphdr", title: "Application Header" },
  { id: "body", title: "Body" },
  { id: "val", title: "Validation" },
];

const LABEL_MAP = new Map(mxLabels.map((entry) => [entry.tag, entry.label]));

function labelize(value) {
  return String(value).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/\./g, " ").trim();
}

function displayLabel(tagOrPath) {
  const tag = String(tagOrPath).split(".").pop()?.replace(/\[\d+\]/g, "") || String(tagOrPath);
  return LABEL_MAP.get(tag) || labelize(tag);
}

function pathTag(path) {
  const clean = String(path).replace(/^(Document|AppHdr)\./, "");
  return `<${clean.split(".").map((part) => part.replace(/\[\d+\]/g, "")).join("><")}>`;
}

function xmlEscape(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function parseXml(raw) {
  const doc = new DOMParser().parseFromString(raw, "application/xml");
  return doc.querySelector("parsererror") ? null : doc;
}

function childElements(node) {
  return Array.from(node?.children || []);
}

function findAllByLocalName(node, name) {
  return childElements(node).filter((child) => child.localName === name);
}

function findRootNode(doc, rootName) {
  const root = doc.documentElement;
  if (!root) return null;
  if (root.localName === rootName) return root;
  return root.getElementsByTagNameNS("*", rootName)[0] || null;
}

function collectParticleState(schema, xmlParent, particle, path, nextValues, nextCounts, nextChoices) {
  if (!particle) return;

  if (particle.kind === "sequence") {
    for (const child of particle.children || []) {
      collectParticleState(schema, xmlParent, child, path, nextValues, nextCounts, nextChoices);
    }
    return;
  }

  if (particle.kind === "choice") {
    const options = (particle.children || []).filter((child) => child.kind === "element");
    const selected = options.find((option) => findAllByLocalName(xmlParent, option.name).length > 0);
    if (!selected) return;
    nextChoices[`${path}.__choice`] = selected.name;
    collectParticleState(schema, xmlParent, selected, path, nextValues, nextCounts, nextChoices);
    return;
  }

  if (particle.kind !== "element") return;

  const nodes = findAllByLocalName(xmlParent, particle.name);
  if (!nodes.length) return;

  const fullPath = `${path}.${particle.name}`;
  if (particle.maxOccurs !== 1) {
    nextCounts[fullPath] = nodes.length;
  }

  const typeInfo = particle.inlineComplexType || particle.inlineSimpleType || resolveType(schema, particle.type);

  nodes.forEach((node, index) => {
    const resolvedPath = particle.maxOccurs === 1 ? fullPath : `${fullPath}[${index}]`;
    if (!typeInfo || typeInfo.kind === "simple" || typeInfo.kind === "builtin" || typeInfo.model === "simpleContent") {
      nextValues[resolvedPath] = (node.textContent || "").trim();
      if (typeInfo?.model === "simpleContent") {
        for (const attribute of Array.from(node.attributes || [])) {
          nextValues[`${resolvedPath}@${attribute.name}`] = attribute.value;
        }
      }
      return;
    }

    for (const child of typeInfo.children || []) {
      collectParticleState(schema, node, child, resolvedPath, nextValues, nextCounts, nextChoices);
    }
  });
}

function parseSchemaXmlToState(raw, schema, current) {
  const doc = parseXml(raw);
  if (!doc || !schema?.root) return null;
  const rootNode = findRootNode(doc, schema.root.name);
  if (!rootNode) return null;

  const nextValues = { ...current.values };
  const nextCounts = { ...current.counts };
  const nextChoices = { ...current.choices };
  const rootType = schema.root.inlineComplexType || resolveType(schema, schema.root.type);

  for (const particle of rootType?.children || []) {
    collectParticleState(schema, rootNode, particle, schema.root.name, nextValues, nextCounts, nextChoices);
  }

  return { ...current, values: nextValues, counts: nextCounts, choices: nextChoices };
}

function buildMxEnvelope(appHdrXml, documentXml) {
  const appHdrBody = String(appHdrXml || "").replace(/^\s*<\?xml[^>]*>\s*/i, "").trim();
  const documentBody = String(documentXml || "").replace(/^\s*<\?xml[^>]*>\s*/i, "").trim();
  return ['<?xml version="1.0" encoding="UTF-8"?>', appHdrBody, documentBody].filter(Boolean).join("\n");
}

function findMatchingBahSpec(catalog, selectedSpec) {
  if (!catalog?.specs || !selectedSpec) return null;
  if (selectedSpec.id.endsWith("_BAH")) return selectedSpec;
  return (
    catalog.specs.find((spec) => spec.id === `${selectedSpec.id}_BAH`) ||
    catalog.specs.find((spec) => spec.id.startsWith(`${selectedSpec.id}-`) && spec.id.endsWith("_BAH")) ||
    catalog.specs.find((spec) => spec.id.startsWith(selectedSpec.id.split("-")[0]) && spec.id.endsWith("_BAH")) ||
    null
  );
}

function expandPathAncestors(path, setOpenSections) {
  const parts = String(path).split(".");
  let current = parts[0];
  const next = {};
  for (let index = 1; index < parts.length; index += 1) {
    current = `${current}.${parts[index]}`;
    next[current] = true;
  }
  setOpenSections((prev) => ({ ...prev, ...next }));
}

function buildErrorMap(issues, showAll, touchedFields) {
  const map = {};
  for (const issue of issues) {
    if (issue.level !== "error") continue;
    if (!showAll && !touchedFields[issue.fieldPath]) continue;
    if (!map[issue.fieldPath]) {
      map[issue.fieldPath] = issue;
    }
  }
  return map;
}

function SectionBlock({
  title,
  children,
  level = 1,
  controls = null,
  className = "",
  defaultOpen = true,
  collapsible = true,
  sectionKey = "",
  openSections,
  setOpenSections,
}) {
  const [openLocal, setOpenLocal] = useState(defaultOpen);
  const controlled = Boolean(sectionKey && openSections && setOpenSections);
  const open = controlled ? (openSections[sectionKey] ?? defaultOpen) : openLocal;

  const toggle = () => {
    if (!collapsible) return;
    if (controlled) {
      setOpenSections((current) => ({ ...current, [sectionKey]: !open }));
      return;
    }
    setOpenLocal((current) => !current);
  };

  return (
    <section className={`simple-group simple-level-${Math.min(level, 4)} ${className}`.trim()}>
      <div
        className={`simple-group-header ${collapsible ? "clickable" : ""}`}
        onClick={toggle}
        onKeyDown={(event) => {
          if (!collapsible) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            toggle();
          }
        }}
        role={collapsible ? "button" : undefined}
        tabIndex={collapsible ? 0 : undefined}
        aria-expanded={collapsible ? open : undefined}
      >
        <h3 className="simple-group-title">{title}</h3>
        <div className="simple-group-controls">
          {controls}
          {collapsible ? <span className={`simple-group-chevron ${open ? "open" : ""}`} aria-hidden="true" /> : null}
        </div>
      </div>
      {open ? <div className="simple-group-body">{children}</div> : null}
    </section>
  );
}

function FieldRow({
  kind,
  label,
  tag,
  badge,
  value,
  onChange,
  onBlur,
  placeholder,
  readOnly = false,
  type = "text",
  options = null,
  fieldPath = "",
  fixedValue = null,
  className = "",
  helpLines = [],
  error = null,
}) {
  const [showHelp, setShowHelp] = useState(false);
  return (
    <div className={`field-row ${kind} ${error ? "has-error" : ""} ${className}`.trim()}>
      <div className="field-label">
        <div className="field-name-row">
          <span className="field-name">{label}</span>
          {(tag || helpLines.length) ? (
            <button
              type="button"
              className={`field-info-btn ${showHelp ? "on" : ""}`}
              onClick={() => setShowHelp((current) => !current)}
              aria-label={`Show help for ${label}`}
              title="Show field help"
            >
              ?
            </button>
          ) : null}
        </div>
        {showHelp ? (
          <div className="field-help-panel">
            {tag ? <span className="field-path">{tag}</span> : null}
            {helpLines.map((line) => <span key={`${fieldPath}-${line}`} className="field-help-line">{line}</span>)}
          </div>
        ) : null}
        <div className="field-badges">
          <span className={`pill ${kind === "M" ? "pM" : kind === "F" ? "pF" : "pO"}`}>{badge}</span>
        </div>
      </div>
      <div className="field-input">
        {fixedValue !== null ? (
          <span className="fixlbl">{fixedValue}</span>
        ) : options ? (
          <select data-field-path={fieldPath} value={value || ""} onChange={(event) => onChange(event.target.value)} onBlur={onBlur}>
            <option value="">-- Select --</option>
            {options.map((option) => <option key={option.value} value={option.value}>{option.label || option.value}</option>)}
          </select>
        ) : (
          <input
            data-field-path={fieldPath}
            type={type}
            value={value || ""}
            onChange={(event) => onChange(event.target.value)}
            onBlur={onBlur}
            placeholder={placeholder}
            readOnly={readOnly}
          />
        )}
        {error ? <span className="field-error">{error.message}</span> : null}
      </div>
    </div>
  );
}

function ParticleFields({
  schema,
  particle,
  path,
  formState,
  setFormState,
  depth = 1,
  fieldErrors = {},
  markFieldTouched = () => {},
  openSections,
  setOpenSections,
}) {
  if (!particle) return null;

  if (particle.kind === "sequence") {
    return particle.children.map((child, index) => (
      <ParticleFields
        key={`${path}.seq.${index}`}
        schema={schema}
        particle={child}
        path={path}
        formState={formState}
        setFormState={setFormState}
        depth={depth}
        fieldErrors={fieldErrors}
        markFieldTouched={markFieldTouched}
        openSections={openSections}
        setOpenSections={setOpenSections}
      />
    ));
  }

  if (particle.kind === "choice") {
    const options = particle.children.filter((child) => child.kind === "element");
    const choiceKey = `${path}.__choice`;
    const selected = formState.choices[choiceKey] || options[0]?.name || "";
    return (
      <SectionBlock
        title="Choose one option"
        level={Math.max(1, depth - 1)}
        className={`simple-depth-${Math.min(depth, 4)}`}
        defaultOpen={depth <= 2}
        sectionKey={choiceKey}
        openSections={openSections}
        setOpenSections={setOpenSections}
      >
        <div className="choice-block">
          <label>Branch</label>
          <select
            value={selected}
            onChange={(event) => setFormState((current) => ({
              ...current,
              choices: {
                ...current.choices,
                [choiceKey]: event.target.value,
              },
            }))}
          >
            {options.map((option) => <option key={option.name} value={option.name}>{displayLabel(option.name)}</option>)}
          </select>
        </div>
        {options.filter((option) => option.name === selected).map((option) => (
          <ParticleFields
            key={`${path}.${option.name}`}
            schema={schema}
            particle={option}
            path={path}
            formState={formState}
            setFormState={setFormState}
            depth={depth}
            fieldErrors={fieldErrors}
            markFieldTouched={markFieldTouched}
            openSections={openSections}
            setOpenSections={setOpenSections}
          />
        ))}
      </SectionBlock>
    );
  }

  if (particle.kind !== "element") return null;

  const element = particle;
  const fullPath = `${path}.${element.name}`;
  const typeInfo = element.inlineComplexType || element.inlineSimpleType || resolveType(schema, element.type);
  const title = displayLabel(element.name);
  const required = element.minOccurs > 0;
  const kind = required ? "M" : "O";
  const badge = required ? "Mandatory" : "Optional";
  const helpLines = buildFieldHelp({
    label: title,
    path: fullPath,
    typeInfo,
    required,
    doc: typeInfo?.doc || element.doc || "",
  });
  const repeatable = element.maxOccurs !== 1;
  const occurrenceCount = countForElement(fullPath, element, formState.counts);
  const minimumCount = Math.max(element.minOccurs || 0, 1);
  const maximumCount = maxOccursValue(element);
  const maxLabel = element.maxOccurs === "unbounded" ? "Unlimited" : `${element.maxOccurs || 1}`;

  const updateCount = (nextCount) => {
    setFormState((current) => ({
      ...current,
      counts: {
        ...current.counts,
        [fullPath]: nextCount,
      },
    }));
  };

  const addOccurrence = () => {
    if (!repeatable || occurrenceCount >= maximumCount) return;
    updateCount(occurrenceCount + 1);
  };

  const removeOccurrence = (index) => {
    if (!repeatable || occurrenceCount <= minimumCount) return;
    setFormState((current) => {
      const nextValues = {};
      const nextChoices = {};
      const removedPrefix = `${fullPath}[${index}]`;

      Object.entries(current.values).forEach(([key, currentValue]) => {
        if (key === removedPrefix || key.startsWith(`${removedPrefix}.`) || key.startsWith(`${removedPrefix}@`) || key.startsWith(`${removedPrefix}[`)) {
          return;
        }
        nextValues[key] = currentValue;
      });

      Object.entries(current.choices).forEach(([key, currentValue]) => {
        if (key === `${removedPrefix}.__choice` || key.startsWith(`${removedPrefix}.`) || key.startsWith(`${removedPrefix}[`)) {
          return;
        }
        nextChoices[key] = currentValue;
      });

      for (let from = index + 1; from < occurrenceCount; from += 1) {
        const fromPrefix = `${fullPath}[${from}]`;
        const toPrefix = `${fullPath}[${from - 1}]`;

        Object.keys(nextValues).forEach((key) => {
          if (key === fromPrefix || key.startsWith(`${fromPrefix}.`) || key.startsWith(`${fromPrefix}@`) || key.startsWith(`${fromPrefix}[`)) {
            const nextKey = `${toPrefix}${key.slice(fromPrefix.length)}`;
            nextValues[nextKey] = nextValues[key];
            delete nextValues[key];
          }
        });

        Object.keys(nextChoices).forEach((key) => {
          if (key === `${fromPrefix}.__choice` || key.startsWith(`${fromPrefix}.`) || key.startsWith(`${fromPrefix}[`)) {
            const nextKey = `${toPrefix}${key.slice(fromPrefix.length)}`;
            nextChoices[nextKey] = nextChoices[key];
            delete nextChoices[key];
          }
        });
      }

      return {
        ...current,
        values: nextValues,
        choices: nextChoices,
        counts: {
          ...current.counts,
          [fullPath]: Math.max(minimumCount, occurrenceCount - 1),
        },
      };
    });
  };

  const repeatControls = (index) => {
    if (!repeatable) return null;
    const canAdd = occurrenceCount < maximumCount && index === occurrenceCount - 1;
    const canRemove = occurrenceCount > minimumCount;
    return (
      <div className="repeat-controls">
        <span className="repeat-meta">Count: {occurrenceCount}  MinOcc: {element.minOccurs || 0}  MaxOcc: {maxLabel}</span>
        <div className="repeat-actions">
          {canAdd ? <button type="button" className="rep-btn add" onClick={addOccurrence}>+</button> : null}
          {canRemove ? <button type="button" className="rep-btn remove" onClick={() => removeOccurrence(index)}>-</button> : null}
        </div>
      </div>
    );
  };

  if (!typeInfo || typeInfo.kind === "simple" || typeInfo.kind === "builtin" || typeInfo.model === "simpleContent") {
    const inputType = inferControl(typeInfo);
    const options = typeInfo?.enumerations?.length ? typeInfo.enumerations : null;
    return Array.from({ length: occurrenceCount }, (_, index) => {
      const fieldPath = repeatable ? `${fullPath}[${index}]` : fullPath;
      const value = formState.values[fieldPath] || "";
      return (
        <div key={fieldPath} className="repeatable-block">
          <FieldRow
            kind={kind}
            label={title}
            tag={pathTag(fieldPath)}
            badge={badge}
            value={value}
            onChange={(nextValue) => {
              setFormState((current) => ({
                ...current,
                values: {
                  ...current.values,
                  [fieldPath]: nextValue,
                },
              }));
              markFieldTouched(fieldPath, true);
            }}
            onBlur={() => markFieldTouched(fieldPath, true)}
            placeholder={typeInfo?.doc || element.doc || ""}
            readOnly={badge === "Fixed"}
            type={inputType}
            options={options}
            fieldPath={fieldPath}
            className={`simple-field simple-depth-${Math.min(depth, 4)}`}
            helpLines={helpLines}
            error={fieldErrors[fieldPath] || null}
          />
          {repeatControls(index)}
        </div>
      );
    });
  }

  return Array.from({ length: occurrenceCount }, (_, index) => {
    const nodePath = repeatable ? `${fullPath}[${index}]` : fullPath;
    return (
      <div key={nodePath} className="repeatable-block">
        <SectionBlock
          title={title}
          level={Math.max(1, depth)}
          className={`simple-depth-${Math.min(depth, 4)}`}
          defaultOpen={depth <= 2}
          sectionKey={nodePath}
          openSections={openSections}
          setOpenSections={setOpenSections}
        >
          {(typeInfo.children || []).map((child, childIndex) => (
            <ParticleFields
              key={`${nodePath}.${childIndex}`}
              schema={schema}
              particle={child}
              path={nodePath}
              formState={formState}
              setFormState={setFormState}
              depth={depth + 1}
              fieldErrors={fieldErrors}
              markFieldTouched={markFieldTouched}
              openSections={openSections}
              setOpenSections={setOpenSections}
            />
          ))}
        </SectionBlock>
        {repeatControls(index)}
      </div>
    );
  });
}

function collectTopLevelSections(particles) {
  const sections = [];
  const visit = (items) => {
    for (const item of items || []) {
      if (!item) continue;
      if (item.kind === "element") {
        sections.push(item);
      } else if (item.kind === "sequence") {
        visit(item.children);
      } else if (item.kind === "choice") {
        sections.push(item);
      }
    }
  };
  visit(particles);
  return sections;
}

function partitionAppHdrSections(schema) {
  const rootType = schema?.root?.inlineComplexType || resolveType(schema, schema?.root?.type);
  const sections = collectTopLevelSections(rootType?.children || []);
  return {
    sender: sections.filter((particle) => particle.kind === "element" && particle.name === "Fr"),
    receiver: sections.filter((particle) => particle.kind === "element" && particle.name === "To"),
    message: sections.filter((particle) => !(particle.kind === "element" && (particle.name === "Fr" || particle.name === "To"))),
  };
}

function ApplicationHeaderPanel({ schema, formState, setFormState, fieldErrors, markFieldTouched, openSections, setOpenSections }) {
  if (!schema?.root) {
    return <div className="notice">Application Header schema is not available for this MX type.</div>;
  }

  const sections = partitionAppHdrSections(schema);

  return (
    <div className="apphdr-shell">
      <div className="section-header">
        <h2>Application Header</h2>
        <span className="section-badge">ISO 20022</span>
      </div>
      <div className="simple-panel">
        <SectionBlock title="Sender" level={1} defaultOpen sectionKey="AppHdr.Fr" openSections={openSections} setOpenSections={setOpenSections}>
          {sections.sender.map((particle, index) => (
            <ParticleFields
              key={`apphdr-sender-${index}`}
              schema={schema}
              particle={particle}
              path={schema.root.name}
              formState={formState}
              setFormState={setFormState}
              depth={1}
              fieldErrors={fieldErrors}
              markFieldTouched={markFieldTouched}
              openSections={openSections}
              setOpenSections={setOpenSections}
            />
          ))}
        </SectionBlock>
        <SectionBlock title="Receiver" level={1} defaultOpen sectionKey="AppHdr.To" openSections={openSections} setOpenSections={setOpenSections}>
          {sections.receiver.map((particle, index) => (
            <ParticleFields
              key={`apphdr-receiver-${index}`}
              schema={schema}
              particle={particle}
              path={schema.root.name}
              formState={formState}
              setFormState={setFormState}
              depth={1}
              fieldErrors={fieldErrors}
              markFieldTouched={markFieldTouched}
              openSections={openSections}
              setOpenSections={setOpenSections}
            />
          ))}
        </SectionBlock>
        <SectionBlock title="Message Details" level={1} defaultOpen sectionKey="AppHdr.MessageDetails" openSections={openSections} setOpenSections={setOpenSections}>
          {sections.message.map((particle, index) => (
            <ParticleFields
              key={`apphdr-message-${index}`}
              schema={schema}
              particle={particle}
              path={schema.root.name}
              formState={formState}
              setFormState={setFormState}
              depth={1}
              fieldErrors={fieldErrors}
              markFieldTouched={markFieldTouched}
              openSections={openSections}
              setOpenSections={setOpenSections}
            />
          ))}
        </SectionBlock>
      </div>
    </div>
  );
}

function BodyPanel({ selectedSpec, schema, formState, setFormState, fieldErrors, markFieldTouched, openSections, setOpenSections }) {
  const rootType = schema?.root?.inlineComplexType || resolveType(schema, schema?.root?.type);
  const sections = useMemo(() => collectTopLevelSections(rootType?.children || []), [rootType]);

  return (
    <div className="body-workbench">
      <div className="section-header">
        <h2>{selectedSpec?.definition?.name || "Document"}</h2>
        <span className="section-badge">&lt;{schema?.root?.name || "Document"}&gt;</span>
      </div>
      <div className="simple-panel">
        {sections.map((section, index) => (
          <ParticleFields
            key={`body-section-${index}`}
            schema={schema}
            particle={section}
            path={schema.root.name}
            formState={formState}
            setFormState={setFormState}
            depth={1}
            fieldErrors={fieldErrors}
            markFieldTouched={markFieldTouched}
            openSections={openSections}
            setOpenSections={setOpenSections}
          />
        ))}
      </div>
    </div>
  );
}

function ValidationPanel({
  validationResult,
  activeErrorIndex,
  setActiveErrorIndex,
  onRunValidation,
  onJumpToError,
}) {
  const { hasRun = false, errors = [], warnings = [], filled = 0 } = validationResult;
  const currentError = errors[activeErrorIndex] || null;
  const width = hasRun ? (errors.length ? Math.max(8, 100 - errors.length * 8) : Math.min(100, 20 + filled * 4)) : 0;

  return (
    <div>
      <div className="section-header">
        <h2>Validation Report</h2>
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 8 }}>
          {errors.length ? (
            <div className="error-nav">
              <button className="btn btn-ghost" onClick={() => setActiveErrorIndex((current) => Math.max(0, current - 1))}>Prev</button>
              <span className="error-nav-label">E {activeErrorIndex + 1}/{errors.length}</span>
              <button className="btn btn-ghost" onClick={() => setActiveErrorIndex((current) => Math.min(errors.length - 1, current + 1))}>Next</button>
            </div>
          ) : null}
          <button className="btn btn-pri" onClick={onRunValidation}>{hasRun ? "Re-run Validation" : "Run Validation"}</button>
        </div>
      </div>

      <div className="card" style={{ overflow: "visible" }}>
        <div className="val-stats">
          <div className="vstat"><div className={`vsn ${errors.length === 0 && hasRun ? "ok" : ""}`}>{errors.length === 0 && hasRun ? 1 : 0}</div><div className="vsl">Ready</div></div>
          <div className="vstat"><div className="vsn er">{errors.length}</div><div className="vsl">Errors</div></div>
          <div className="vstat"><div className="vsn wn">{warnings.length}</div><div className="vsl">Warnings</div></div>
          <div className="vstat"><div className="vsn">{filled}</div><div className="vsl">Filled</div></div>
        </div>
        <div className="vpbar"><div className="vpfill" style={{ width: `${width}%` }} /></div>
        <div className="val-list">
          {!hasRun ? <div className="vi wn"><span className="vi-icon">!</span><div>Click Run Validation to check the Header and Body against XSD rules.</div></div> : null}
          {hasRun && !errors.length ? <div className="vi ok"><span className="vi-icon">OK</span><div>Validation passed for the active Header and Body form values.</div></div> : null}
          {currentError ? (
            <div className="vi er current">
              <span className="vi-icon">E</span>
              <div>
                <strong>{currentError.label}</strong> - <code style={{ fontSize: 10 }}>{currentError.path}</code>: {currentError.message}
              </div>
            </div>
          ) : null}
          {errors.map((issue, index) => (
            <button
              type="button"
              key={`${issue.path}-${index}`}
              className={`val-row ${index === activeErrorIndex ? "active" : ""}`}
              onClick={() => {
                setActiveErrorIndex(index);
                onJumpToError(issue);
              }}
            >
              <span className="val-row-type">{issue.severity}</span>
              <span className="val-row-tab">{issue.tab}</span>
              <span className="val-row-label">{issue.label}</span>
              <span className="val-row-path">{issue.path}</span>
              <span className="val-row-msg">{issue.message}</span>
              <span className="val-row-value">{issue.value == null ? "" : String(issue.value)}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [catalog, setCatalog] = useState(null);
  const [selectedSpecId, setSelectedSpecId] = useState("");
  const [activeNav, setActiveNav] = useState("apphdr");
  const [viewMode, setViewMode] = useState("interactive");
  const [detail, setDetail] = useState({ bodySchema: null, bahSchema: null });
  const [formState, setFormState] = useState({ values: {}, counts: {}, choices: {} });
  const [openSections, setOpenSections] = useState({});
  const [touchedFields, setTouchedFields] = useState({});
  const [validationResult, setValidationResult] = useState({ hasRun: false, filled: 0, errors: [], warnings: [] });
  const [activeErrorIndex, setActiveErrorIndex] = useState(0);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [bodyRawText, setBodyRawText] = useState("");
  const [appRawText, setAppRawText] = useState("");
  const [bodyRawStatus, setBodyRawStatus] = useState("Fill the form to generate XML");
  const [appRawStatus, setAppRawStatus] = useState("Fill the application header to generate XML");

  useEffect(() => {
    loadSpecIndex()
      .then((data) => {
        setCatalog(data);
        const firstMessage = data.specs.find((spec) => !spec.id.endsWith("_BAH")) || data.specs[0] || null;
        setSelectedSpecId(firstMessage?.id || "");
      })
      .catch((loadError) => setError(loadError.message));
  }, []);

  const selectedSpec = useMemo(() => catalog?.specs.find((spec) => spec.id === selectedSpecId) || null, [catalog, selectedSpecId]);
  const bahSpec = useMemo(() => findMatchingBahSpec(catalog, selectedSpec), [catalog, selectedSpec]);

  useEffect(() => {
    if (!selectedSpec) return;

    const files = [selectedSpec.files.definition, selectedSpec.files.services, selectedSpec.files.xsd];
    const bahFiles = bahSpec ? [bahSpec.files.definition, bahSpec.files.services, bahSpec.files.xsd] : [];

    Promise.all([...files, ...bahFiles].map((file) => loadTextAsset(file)))
      .then((loaded) => {
        const [definitionText, servicesText, xsdText, bahDefinitionText, bahServicesText, bahXsdText] = loaded;
        const bodySchema = parseXsdSchema(xsdText);
        const headerSchema = bahXsdText ? parseXsdSchema(bahXsdText) : null;

        setDetail({
          definitionText,
          servicesText,
          xsdText,
          bodySchema,
          bahDefinitionText: bahDefinitionText || "",
          bahServicesText: bahServicesText || "",
          bahXsdText: bahXsdText || "",
          bahSchema: headerSchema,
          selectedSpec,
          bahSpec,
        });

        setFormState({
          values: {
            ...(headerSchema?.root?.name ? { [`${headerSchema.root.name}.MsgDefIdr`]: selectedSpec.id } : {}),
          },
          counts: {},
          choices: {},
        });
        setTouchedFields({});
        setOpenSections({});
        setValidationResult({ hasRun: false, filled: 0, errors: [], warnings: [] });
        setActiveErrorIndex(0);
      })
      .catch((loadError) => setError(loadError.message));
  }, [selectedSpec, bahSpec]);

  const appHeaderXml = useMemo(() => {
    if (!detail.bahSchema) return "";
    return buildXmlRoot(detail.bahSchema, formState, bahSpec?.definition?.namespace || detail.bahSchema.namespace, true);
  }, [detail.bahSchema, formState, bahSpec]);

  const bodyXml = useMemo(() => {
    if (!detail.bodySchema || !selectedSpec) return "";
    return buildXmlDocument(detail.bodySchema, formState, selectedSpec);
  }, [detail.bodySchema, formState, selectedSpec]);

  const mxEnvelopeXml = useMemo(() => buildMxEnvelope(appHeaderXml, bodyXml), [appHeaderXml, bodyXml]);

  useEffect(() => {
    setAppRawText(appHeaderXml);
    setAppRawStatus(appHeaderXml ? "Generated from Application Header form" : "Fill the application header to generate XML");
  }, [appHeaderXml]);

  useEffect(() => {
    setBodyRawText(bodyXml);
    setBodyRawStatus(bodyXml ? "Generated from Body form" : "Fill the body form to generate XML");
  }, [bodyXml]);

  const computedValidation = useMemo(() => {
    const issues = [];
    if (detail.bahSchema?.root) {
      const headerType = detail.bahSchema.root.inlineComplexType || resolveType(detail.bahSchema, detail.bahSchema.root.type);
      for (const particle of headerType?.children || []) {
        validateParticleTree({
          schema: detail.bahSchema,
          particle,
          path: detail.bahSchema.root.name,
          formState,
          tab: "Header",
          displayLabel,
          issues,
        });
      }
    }

    if (detail.bodySchema?.root) {
      const bodyType = detail.bodySchema.root.inlineComplexType || resolveType(detail.bodySchema, detail.bodySchema.root.type);
      for (const particle of bodyType?.children || []) {
        validateParticleTree({
          schema: detail.bodySchema,
          particle,
          path: detail.bodySchema.root.name,
          formState,
          tab: "Body",
          displayLabel,
          issues,
        });
      }
    }

    const filled = Object.entries(formState.values).filter(([, value]) => value !== "" && value != null).length;
    return {
      filled,
      errors: issues.filter((issue) => issue.level === "error"),
      warnings: issues.filter((issue) => issue.level === "warning"),
    };
  }, [detail.bahSchema, detail.bodySchema, formState]);

  const visibleFieldErrors = useMemo(
    () => buildErrorMap(computedValidation.errors, validationResult.hasRun, touchedFields),
    [computedValidation.errors, touchedFields, validationResult.hasRun],
  );

  const markFieldTouched = (path, touched = true) => {
    setTouchedFields((current) => ({ ...current, [path]: touched }));
  };

  const jumpToError = (issue) => {
    setActiveNav(issue.tab === "Header" ? "apphdr" : "body");
    setViewMode("interactive");
    expandPathAncestors(issue.fieldPath, setOpenSections);
    window.setTimeout(() => {
      const target = document.querySelector(`[data-field-path="${CSS.escape(issue.fieldPath)}"]`);
      if (target) {
        target.scrollIntoView({ block: "center", behavior: "smooth" });
        target.focus();
      }
    }, 100);
  };

  const runValidation = () => {
    setValidationResult({
      hasRun: true,
      filled: computedValidation.filled,
      errors: computedValidation.errors,
      warnings: computedValidation.warnings,
    });
    setActiveErrorIndex(0);
    setActiveNav("val");
    setViewMode("interactive");
    return computedValidation.errors.length === 0;
  };

  const clearAll = () => {
    setFormState({
      values: {
        ...(detail.bahSchema?.root?.name ? { [`${detail.bahSchema.root.name}.MsgDefIdr`]: selectedSpec?.id || "" } : {}),
      },
      counts: {},
      choices: {},
    });
    setTouchedFields({});
    setOpenSections({});
    setValidationResult({ hasRun: false, filled: 0, errors: [], warnings: [] });
    setActiveErrorIndex(0);
  };

  const onBodyRawChange = (raw) => {
    setBodyRawText(raw);
    const nextState = parseSchemaXmlToState(raw, detail.bodySchema, formState);
    if (!nextState) {
      setBodyRawStatus("XML syntax error or Document node not found");
      return;
    }
    setFormState(nextState);
    setBodyRawStatus("Body form updated from raw XML");
  };

  const onAppRawChange = (raw) => {
    setAppRawText(raw);
    const nextState = parseSchemaXmlToState(raw, detail.bahSchema, formState);
    if (!nextState) {
      setAppRawStatus("XML syntax error or AppHdr node not found");
      return;
    }
    setFormState(nextState);
    setAppRawStatus("Application Header updated from raw XML");
  };

  const handleCopyXml = async () => {
    if (!runValidation()) return;
    await navigator.clipboard.writeText(mxEnvelopeXml);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  const handleDownloadXml = () => {
    if (!runValidation()) return;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([mxEnvelopeXml], { type: "application/xml;charset=utf-8" }));
    link.download = `${selectedSpec?.id || "message"}.xml`;
    link.click();
  };

  const canShowRaw = activeNav === "apphdr" || activeNav === "body";
  const rawContent = activeNav === "apphdr" ? appRawText : bodyRawText;
  const rawStatus = activeNav === "apphdr" ? appRawStatus : bodyRawStatus;
  const rawOnChange = activeNav === "apphdr" ? onAppRawChange : onBodyRawChange;

  return (
    <>
      <div className="topbar">
        <img className="topbar-logo" src={nxdLogo} alt="NXD" />
        <div className="topbar-divider" />
        <span className="topbar-title">NXT SWIFT Message Creator</span>
        <span className="topbar-sub">{selectedSpec?.definition?.name || "MX Message"}</span>
        <div className="topbar-spec">
          <label>Message Type</label>
          <select value={selectedSpecId} onChange={(event) => setSelectedSpecId(event.target.value)}>
            {(catalog?.specs || []).filter((spec) => !spec.id.endsWith("_BAH")).map((spec) => (
              <option key={spec.id} value={spec.id}>{spec.id}</option>
            ))}
          </select>
        </div>
        <div className="topbar-acts">
          <button className="btn btn-ghost" onClick={clearAll}>Clear</button>
          <button className="btn btn-ghost" onClick={runValidation}>Validate</button>
          <div className="mode-switch">
            <button className={`mode-btn ${viewMode === "interactive" ? "on" : ""}`} onClick={() => setViewMode("interactive")}>Interactive</button>
            <button className={`mode-btn ${viewMode === "raw" ? "on" : ""}`} onClick={() => canShowRaw && setViewMode("raw")} disabled={!canShowRaw}>Raw</button>
          </div>
          <button className="btn btn-grn" onClick={handleCopyXml}>{copied ? "Copied" : "Copy XML"}</button>
          <button className="btn btn-pri" onClick={handleDownloadXml}>Download</button>
        </div>
      </div>

      <div className="shell">
        <div className="desktop-frame">
          <div className="workspace-titlebar">
            <div className="workspace-title">
              MX Message: {selectedSpec?.id || "New"} - {selectedSpec?.definition?.name || "Message"}
            </div>
          </div>
          <div className="workspace-tabs">
            {NAV.map((item) => (
              <button
                key={item.id}
                className={`workspace-tab ${activeNav === item.id ? "on" : ""}`}
                onClick={() => {
                  setActiveNav(item.id);
                  if (item.id === "val") setViewMode("interactive");
                }}
              >
                {item.title}
              </button>
            ))}
          </div>

          <div className="form-area">
            {error ? <div className="vi er" style={{ marginBottom: 12 }}><span className="vi-icon">E</span><div>{error}</div></div> : null}

            {viewMode === "interactive" || !canShowRaw ? (
              <>
                {activeNav === "apphdr" ? (
                  <ApplicationHeaderPanel
                    schema={detail.bahSchema}
                    formState={formState}
                    setFormState={setFormState}
                    fieldErrors={visibleFieldErrors}
                    markFieldTouched={markFieldTouched}
                    openSections={openSections}
                    setOpenSections={setOpenSections}
                  />
                ) : null}

                {activeNav === "body" && detail.bodySchema ? (
                  <BodyPanel
                    selectedSpec={selectedSpec}
                    schema={detail.bodySchema}
                    formState={formState}
                    setFormState={setFormState}
                    fieldErrors={visibleFieldErrors}
                    markFieldTouched={markFieldTouched}
                    openSections={openSections}
                    setOpenSections={setOpenSections}
                  />
                ) : null}

                {activeNav === "val" ? (
                  <ValidationPanel
                    validationResult={validationResult}
                    activeErrorIndex={activeErrorIndex}
                    setActiveErrorIndex={setActiveErrorIndex}
                    onRunValidation={runValidation}
                    onJumpToError={jumpToError}
                  />
                ) : null}
              </>
            ) : (
              <div className="raw-workspace">
                <div className="raw-workspace-bar">
                  <span className="raw-title">{activeNav === "apphdr" ? "Application Header Raw XML" : "Body Raw XML"}</span>
                  <span className="raw-status">{rawStatus}</span>
                </div>
                <textarea
                  className="raw-workspace-textarea"
                  spellCheck="false"
                  value={rawContent}
                  onChange={(event) => rawOnChange(event.target.value)}
                  placeholder="XML output appears here as you fill the form..."
                />
              </div>
            )}
          </div>
        </div>
      </div>

      <div id="xml_out" style={{ display: "none" }}>{xmlEscape(mxEnvelopeXml)}</div>
    </>
  );
}
