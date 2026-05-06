import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { loadSpecIndex, loadTextAsset } from "./lib/specLoader";
import { parseXsdSchema, resolveType } from "./lib/xsdParser";
import { buildXmlDocument } from "./lib/xmlBuilder";
import nxdLogo from "./assets/nxd-logo.svg";

// ── Nav sections ──────────────────────────────────────────────────────────────
const NAV = [
  { id: "ph",     icon: "⊞",  label: "PH",   title: "Product Header" },
  { id: "apphdr", icon: "⊟",  label: "App",  title: "Application Header" },
  { id: "body",   icon: "☰",  label: "Body", title: "Body" },
  { id: "val",    icon: "✓",  label: "Val",  title: "Validation" },
];

// ── Helpers ───────────────────────────────────────────────────────────────────
function labelize(v) {
  return v.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/\./g, " ").trim();
}

function pathTag(path) {
  const clean = path.replace(/^Document\./, "");
  return `<${clean.split(".").map((p) => p.replace(/\[\d+\]/, "")).join("><")}>`;
}

function inferControl(ti) {
  const n = ti?.name || ti?.base || "";
  if (/dateTime/i.test(n)) return "datetime-local";
  if (/date/i.test(n)) return "date";
  if (/time/i.test(n)) return "time";
  if (/amount|decimal|number|rate/i.test(n)) return "number";
  return "text";
}

function summarizeConstraints(ti) {
  if (!ti) return "";
  const p = [];
  if (ti.pattern) p.push(ti.pattern);
  if (ti.maxLength != null) p.push(`max ${ti.maxLength}`);
  if (ti.totalDigits != null) p.push(`${ti.totalDigits} digits`);
  if (ti.fractionDigits != null) p.push(`${ti.fractionDigits} dec`);
  return p.join(" · ");
}

function validateSimpleValue(value, ti, label, path) {
  const issues = [];
  if (!ti || !value) return issues;
  const text = String(value);
  if (ti.maxLength != null && text.length > ti.maxLength)
    issues.push({ level: "error", label, path, message: `Length ${text.length} exceeds max ${ti.maxLength}.` });
  if (ti.pattern) {
    try { if (!new RegExp(`^${ti.pattern}$`).test(text)) issues.push({ level: "error", label, path, message: `Doesn't match pattern ${ti.pattern}.` }); } catch {}
  }
  if (ti.totalDigits != null) {
    const d = text.replace(/[^0-9]/g, "").length;
    if (d > ti.totalDigits) issues.push({ level: "error", label, path, message: `Digits ${d} exceed max ${ti.totalDigits}.` });
  }
  if (ti.fractionDigits != null && text.includes(".")) {
    const dec = text.split(".")[1]?.length || 0;
    if (dec > ti.fractionDigits) issues.push({ level: "error", label, path, message: `Decimal places ${dec} exceed max ${ti.fractionDigits}.` });
  }
  return issues;
}

function hasValueInSubtree(values, path) {
  return Object.entries(values).some(([k, v]) =>
    v && (k === path || k.startsWith(`${path}.`) || k.startsWith(`${path}@`) || k.startsWith(`${path}[`))
  );
}

function isChoiceParticleActive(particle, path, formState) {
  return particle.children.filter((c) => c.kind === "element").some((o) => hasValueInSubtree(formState.values, `${path}.${o.name}`));
}

function collectVisibleFieldPaths() {
  return new Set(Array.from(document.querySelectorAll("[data-field-path]")).map((n) => n.getAttribute("data-field-path")).filter(Boolean));
}

function xmlEscape(t) {
  return String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function parseXml(raw) {
  const doc = new DOMParser().parseFromString(raw, "application/xml");
  return doc.querySelector("parsererror") ? null : doc;
}

function childElements(node) { return Array.from(node?.children || []); }
function findFirstByLocalName(node, name) { return childElements(node).find((c) => c.localName === name) || null; }
function findAllByLocalName(node, name) { return childElements(node).filter((c) => c.localName === name); }
function findPathText(node, names) {
  let cur = node;
  for (const n of names) { cur = findFirstByLocalName(cur, n); if (!cur) return ""; }
  return (cur.textContent || "").trim();
}
function findAppHdrNode(doc) {
  const r = doc.documentElement;
  if (!r) return null;
  if (r.localName === "AppHdr") return r;
  return r.getElementsByTagNameNS("*", "AppHdr")[0] || null;
}
function findDocumentNode(doc) {
  const r = doc.documentElement;
  if (!r) return null;
  if (r.localName === "Document") return r;
  return r.getElementsByTagNameNS("*", "Document")[0] || null;
}

function collectBodyStateFromXmlNode(schema, node, element, path, nextValues, nextCounts, nextChoices) {
  const ti = element.inlineComplexType || element.inlineSimpleType || resolveType(schema, element.type);
  if (!ti || ti.kind === "simple" || ti.kind === "builtin" || ti.model === "simpleContent") {
    nextValues[path] = (node.textContent || "").trim();
    if (ti?.model === "simpleContent") for (const a of Array.from(node.attributes || [])) nextValues[`${path}@${a.name}`] = a.value;
    return;
  }
  if (!ti.children?.length) return;
  for (const p of ti.children) collectParticleState(schema, node, p, path, nextValues, nextCounts, nextChoices);
}

function collectParticleState(schema, xmlParent, particle, path, nextValues, nextCounts, nextChoices) {
  if (!particle) return;
  if (particle.kind === "sequence") { for (const c of particle.children) collectParticleState(schema, xmlParent, c, path, nextValues, nextCounts, nextChoices); return; }
  if (particle.kind === "choice") {
    const opts = particle.children.filter((c) => c.kind === "element");
    const sel = opts.find((o) => findAllByLocalName(xmlParent, o.name).length > 0);
    if (!sel) return;
    nextChoices[`${path}.__choice`] = sel.name;
    collectParticleState(schema, xmlParent, sel, path, nextValues, nextCounts, nextChoices);
    return;
  }
  if (particle.kind !== "element") return;
  const nodes = findAllByLocalName(xmlParent, particle.name);
  if (!nodes.length) return;
  const fullPath = `${path}.${particle.name}`;
  if (particle.maxOccurs !== 1) nextCounts[fullPath] = nodes.length;
  nodes.forEach((n, i) => {
    const tp = particle.maxOccurs === 1 ? fullPath : `${fullPath}[${i}]`;
    collectBodyStateFromXmlNode(schema, n, particle, tp, nextValues, nextCounts, nextChoices);
  });
}

function parseBodyXmlToState(raw, schema, current) {
  const doc = parseXml(raw);
  if (!doc) return null;
  const documentNode = findDocumentNode(doc);
  if (!documentNode || !schema?.root) return null;
  const nextValues = { ...current.values };
  const nextCounts = {}, nextChoices = {};
  const rootType = resolveType(schema, schema.root.type);
  for (const p of rootType?.children || []) collectParticleState(schema, documentNode, p, schema.root.name, nextValues, nextCounts, nextChoices);
  return { ...current, values: nextValues, counts: nextCounts, choices: nextChoices };
}

function parseApplicationHeaderXmlToState(raw, current) {
  const doc = parseXml(raw);
  if (!doc) return null;
  const appHdr = findAppHdrNode(doc);
  if (!appHdr) return null;
  return {
    ...current,
    values: {
      ...current.values,
      "Document.AppHdr.Fr.OrgId.Id.OrgId.AnyBIC": findPathText(appHdr, ["Fr", "OrgId", "Id", "OrgId", "AnyBIC"]),
      "Document.AppHdr.To.OrgId.Id.OrgId.AnyBIC": findPathText(appHdr, ["To", "OrgId", "Id", "OrgId", "AnyBIC"]),
      "Document.AppHdr.BizMsgIdr": findPathText(appHdr, ["BizMsgIdr"]),
      "Document.AppHdr.MsgDefIdr": findPathText(appHdr, ["MsgDefIdr"]),
      "Document.AppHdr.BizSvc": findPathText(appHdr, ["BizSvc"]),
      "Document.AppHdr.CreDt": findPathText(appHdr, ["CreDt"]),
    },
  };
}

function buildApplicationHeaderXml(selectedSpec, formState) {
  const get = (k) => formState.values[k] || "";
  const tag = (indent, name, value) => `${indent}<${name}>${xmlEscape(value)}</${name}>`;
  return [
    '<AppHdr xmlns="urn:iso:std:iso:20022:tech:xsd:head.001.001.02">',
    "  <Fr>",
    "    <OrgId>",
    "      <Id>",
    "        <OrgId>",
    tag("          ", "AnyBIC", get("Document.AppHdr.Fr.OrgId.Id.OrgId.AnyBIC")),
    "        </OrgId>",
    "      </Id>",
    "    </OrgId>",
    "  </Fr>",
    "  <To>",
    "    <OrgId>",
    "      <Id>",
    "        <OrgId>",
    tag("          ", "AnyBIC", get("Document.AppHdr.To.OrgId.Id.OrgId.AnyBIC")),
    "        </OrgId>",
    "      </Id>",
    "    </OrgId>",
    "  </To>",
    tag("  ", "BizMsgIdr", get("Document.AppHdr.BizMsgIdr")),
    tag("  ", "MsgDefIdr", selectedSpec?.id || ""),
    tag("  ", "BizSvc", get("Document.AppHdr.BizSvc")),
    tag("  ", "CreDt", get("Document.AppHdr.CreDt")),
    "</AppHdr>",
  ].join("\n");
}

// ── Collapsible Card ──────────────────────────────────────────────────────────
function Card({ title, subtitle, level = 3, badge, defaultOpen = true, children, className = "" }) {
  const [open, setOpen] = useState(defaultOpen);
  const lvCls = level === 1 ? "card-lv1" : level === 2 ? "card-lv2" : "";
  return (
    <div className={`card ${lvCls} ${className}`.trim()}>
      <div className="card-header" onClick={() => setOpen((o) => !o)}>
        <h3>
          {title}
          {subtitle ? <span className="path-tag">{subtitle}</span> : null}
        </h3>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {badge ? <span className={`pill ${badge === "Mandatory" ? "pM" : badge === "Fixed" ? "pF" : "pO"}`}>{badge}</span> : null}
          <span className={`card-chevron ${open ? "open" : ""}`}>▶</span>
        </div>
      </div>
      <div className={`card-body ${open ? "" : "hidden"}`}>{children}</div>
    </div>
  );
}

// ── Field Row ─────────────────────────────────────────────────────────────────
function FieldRow({ kind, label, tag, badge, value, onChange, placeholder, readOnly = false, type = "text", options = null, fieldPath = "", fixedValue = null, className = "" }) {
  return (
    <div className={`field-row ${kind} ${className}`.trim()}>
      <div className="field-label">
        <span className="field-name">{label}</span>
        {tag ? <span className="field-path">{tag}</span> : null}
        <div className="field-badges">
          <span className={`pill ${kind === "M" ? "pM" : kind === "F" ? "pF" : "pO"}`}>{badge}</span>
        </div>
      </div>
      <div className="field-input">
        {fixedValue !== null ? (
          <span className="fixlbl">{fixedValue}</span>
        ) : options ? (
          <select data-field-path={fieldPath} value={value || ""} onChange={(e) => onChange(e.target.value)}>
            <option value="">— Select —</option>
            {options.map((o) => <option key={o.value} value={o.value}>{o.value}</option>)}
          </select>
        ) : (
          <input
            data-field-path={fieldPath}
            type={type}
            value={value || ""}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            readOnly={readOnly}
          />
        )}
      </div>
    </div>
  );
}

// ── Particle Fields ───────────────────────────────────────────────────────────
function ParticleFields({ schema, particle, path, formState, setFormState, depth = 3 }) {
  if (!particle) return null;

  if (particle.kind === "sequence") {
    return particle.children.map((child, i) => (
      <ParticleFields key={`${path}.seq.${i}`} schema={schema} particle={child} path={path} formState={formState} setFormState={setFormState} depth={depth} />
    ));
  }

  if (particle.kind === "choice") {
    const options = particle.children.filter((c) => c.kind === "element");
    const choiceKey = `${path}.__choice`;
    const selected = formState.choices[choiceKey] || options[0]?.name || "";
    return (
      <Card title="Choice" subtitle={pathTag(path)} badge="Optional" level={Math.min(depth, 5)} defaultOpen={depth < 4} className={`tree-card tree-depth-${Math.min(depth, 5)}`}>
        <div className="choice-block">
          <label>Branch</label>
          <select
            value={selected}
            onChange={(e) => setFormState((cur) => ({ ...cur, choices: { ...cur.choices, [choiceKey]: e.target.value } }))}
          >
            {options.map((o) => <option key={o.name} value={o.name}>{o.name}</option>)}
          </select>
        </div>
        {options.filter((o) => o.name === selected).map((o) => (
          <ParticleFields key={`${path}.${o.name}`} schema={schema} particle={o} path={path} formState={formState} setFormState={setFormState} depth={depth} />
        ))}
      </Card>
    );
  }

  if (particle.kind !== "element") return null;

  const element = particle;
  const fullPath = `${path}.${element.name}`;
  const ti = element.inlineComplexType || element.inlineSimpleType || resolveType(schema, element.type);
  const badge = element.minOccurs > 0 ? "Mandatory" : "Optional";
  const kind = element.minOccurs > 0 ? "M" : "O";
  const title = labelize(element.name);
  const tag = `${pathTag(fullPath)}${summarizeConstraints(ti) ? " · " + summarizeConstraints(ti) : ""}`;

  if (!ti || ti.kind === "simple" || ti.kind === "builtin" || ti.model === "simpleContent") {
    const value = formState.values[fullPath] || "";
    const inputType = inferControl(ti);
    const enums = ti?.enumerations?.length ? ti.enumerations : null;
    const setValue = (v) => setFormState((cur) => ({ ...cur, values: { ...cur.values, [fullPath]: v } }));
    return (
      <FieldRow kind={kind} label={title} tag={tag} badge={badge} className={`tree-row tree-depth-${Math.min(depth, 5)}`} value={value} onChange={setValue}
        type={inputType} options={enums} placeholder={ti?.doc || element.doc || ""} fieldPath={fullPath} />
    );
  }

  return (
    <Card title={title} subtitle={pathTag(fullPath)} badge={badge} level={Math.min(depth, 5)} defaultOpen={depth < 4} className={`tree-card tree-depth-${Math.min(depth, 5)}`}>
      {ti.children?.map((child, i) => (
        <ParticleFields key={`${fullPath}.${i}`} schema={schema} particle={child} path={fullPath} formState={formState} setFormState={setFormState} depth={depth + 1} />
      ))}
    </Card>
  );
}

// ── Product Header Panel ──────────────────────────────────────────────────────
function ProductHeaderPanel({ selectedSpec, formState, setFormState }) {
  const sv = (key, val) => setFormState((c) => ({ ...c, values: { ...c.values, [key]: val } }));
  const gv = (key) => formState.values[key] || "";
  return (
    <div>
      <div className="section-header">
        <h2>Product Header</h2>
        <span className="section-badge">Fixed</span>
      </div>
      <div className="notice">Message type is selectable in the top bar. BICs and namespace are configured here.</div>
      <Card title="Sender / Receiver" level={1} defaultOpen>
        <FieldRow kind="F" label="Sender BIC" tag="SWIFT Header" badge="Fixed" value={gv("meta.senderBic")} onChange={(v) => sv("meta.senderBic", v.toUpperCase())} placeholder="e.g. BANKTHB1PSG" />
        <FieldRow kind="F" label="Receiver BIC" tag="SWIFT Header" badge="Fixed" value={gv("meta.receiverBic")} onChange={(v) => sv("meta.receiverBic", v.toUpperCase())} placeholder="e.g. BOTHTHB1PSG" />
      </Card>
      <Card title="Message Metadata" level={1} defaultOpen>
        <FieldRow kind="F" label="Message Type" tag="Spec-driven" badge="Fixed" value={selectedSpec?.id || ""} onChange={() => {}} readOnly />
        <FieldRow kind="F" label="XML Declaration" tag="Fixed header" badge="Fixed" fixedValue='<?xml version="1.0" encoding="UTF-8"?>' onChange={() => {}} />
        <FieldRow kind="F" label="Document Namespace" tag="Spec-driven" badge="Fixed" fixedValue={selectedSpec?.definition.namespace || ""} onChange={() => {}} />
      </Card>
    </div>
  );
}

// ── Application Header Panel ──────────────────────────────────────────────────
function ApplicationHeaderPanel({ selectedSpec, formState, setFormState }) {
  const base = "Document.AppHdr";
  const sv = (k, v) => setFormState((c) => ({ ...c, values: { ...c.values, [k]: v } }));
  const gv = (k) => formState.values[k] || "";
  return (
    <div className="apphdr-shell">
      <div className="section-header">
        <h2>Application Header</h2>
        <span className="section-badge">ISO 20022</span>
      </div>
      <div className="apphdr-stack">
      <Card title="From" subtitle="<Fr>" badge="Mandatory" level={1} defaultOpen className="apphdr-card tree-card tree-depth-1">
        <FieldRow kind="M" label="Sender BIC" tag="<Fr><OrgId><Id><OrgId><AnyBIC>" badge="Mandatory" className="apphdr-row"
          value={gv(`${base}.Fr.OrgId.Id.OrgId.AnyBIC`)} onChange={(v) => sv(`${base}.Fr.OrgId.Id.OrgId.AnyBIC`, v.toUpperCase())}
          fieldPath={`${base}.Fr.OrgId.Id.OrgId.AnyBIC`} />
      </Card>
      <Card title="To" subtitle="<To>" badge="Mandatory" level={1} defaultOpen className="apphdr-card tree-card tree-depth-1">
        <FieldRow kind="M" label="Receiver BIC" tag="<To><OrgId><Id><OrgId><AnyBIC>" badge="Mandatory" className="apphdr-row"
          value={gv(`${base}.To.OrgId.Id.OrgId.AnyBIC`)} onChange={(v) => sv(`${base}.To.OrgId.Id.OrgId.AnyBIC`, v.toUpperCase())}
          fieldPath={`${base}.To.OrgId.Id.OrgId.AnyBIC`} />
      </Card>
      </div>
      <Card title="Message Identifiers" level={1} defaultOpen className="apphdr-card apphdr-meta-card tree-card tree-depth-1">
        <FieldRow kind="M" label="Business Message ID" tag="<BizMsgIdr>" badge="Mandatory" className="apphdr-row"
          value={gv(`${base}.BizMsgIdr`)} onChange={(v) => sv(`${base}.BizMsgIdr`, v)} fieldPath={`${base}.BizMsgIdr`} />
        <FieldRow kind="F" label="Message Definition ID" tag="<MsgDefIdr>" badge="Fixed" className="apphdr-row"
          value={selectedSpec?.id || ""} onChange={() => {}} readOnly fieldPath={`${base}.MsgDefIdr`} />
        <FieldRow kind="O" label="Business Service" tag="<BizSvc>" badge="Optional" className="apphdr-row"
          value={gv(`${base}.BizSvc`)} onChange={(v) => sv(`${base}.BizSvc`, v)}
          placeholder={selectedSpec?.services?.apis?.join(", ") || ""} fieldPath={`${base}.BizSvc`} />
        <FieldRow kind="M" label="Creation Date" tag="<CreDt>" badge="Mandatory" type="datetime-local" className="apphdr-row"
          value={gv(`${base}.CreDt`)} onChange={(v) => sv(`${base}.CreDt`, v)} fieldPath={`${base}.CreDt`} />
      </Card>
    </div>
  );
}

// ── Body Panel ────────────────────────────────────────────────────────────────
function BodyPanel({ selectedSpec, schema, formState, setFormState }) {
  const rootType = resolveType(schema, schema.root?.type);
  return (
    <div className="body-workbench">
      <div className="section-header">
        <h2>{selectedSpec?.definition.name || "Document"}</h2>
        <span className="section-badge">&lt;{schema.root?.name || "Document"}&gt;</span>
      </div>
      {rootType?.children?.map((particle, i) => (
        <ParticleFields key={`body.${i}`} schema={schema} particle={particle} path={schema.root?.name || "Document"} formState={formState} setFormState={setFormState} depth={2} />
      ))}
    </div>
  );
}

// ── Validation Panel ──────────────────────────────────────────────────────────
function collectValidationIssuesFromParticle(schema, particle, path, formState, issues, visiblePaths) {
  if (!particle) return;
  if (particle.kind === "sequence") { for (const c of particle.children) collectValidationIssuesFromParticle(schema, c, path, formState, issues, visiblePaths); return; }
  if (particle.kind === "choice") {
    const options = particle.children.filter((c) => c.kind === "element");
    const choiceKey = `${path}.__choice`;
    const activeChoice = options.find((o) => hasValueInSubtree(formState.values, `${path}.${o.name}`));
    const selected = formState.choices[choiceKey] || activeChoice?.name || options[0]?.name;
    const chosen = options.find((o) => o.name === selected);
    if (!isChoiceParticleActive(particle, path, formState) && !particle.minOccurs > 0) return;
    if (chosen) collectValidationIssuesFromParticle(schema, chosen, path, formState, issues, visiblePaths);
    return;
  }
  if (particle.kind !== "element") return;
  const element = particle;
  const fullPath = `${path}.${element.name}`;
  const ti = element.inlineComplexType || element.inlineSimpleType || resolveType(schema, element.type);
  const isVisible = visiblePaths ? visiblePaths.has(fullPath) : true;
  if (!ti || ti.kind === "simple" || ti.kind === "builtin" || ti.model === "simpleContent") {
    if (!isVisible) return;
    const value = formState.values[fullPath];
    const label = labelize(element.name);
    if (element.minOccurs > 0 && !value) { issues.push({ level: "error", label, path: fullPath, message: "Mandatory value is missing." }); return; }
    issues.push(...validateSimpleValue(value, ti, label, fullPath));
    return;
  }
  if (!hasValueInSubtree(formState.values, fullPath) && !element.minOccurs > 0) return;
  for (const child of ti.children || []) collectValidationIssuesFromParticle(schema, child, fullPath, formState, issues, visiblePaths);
}

function ValidationPanel({ xmlPreview, validationResult, onRunValidation }) {
  const { filled = 0, errors = [], warnings = [], hasRun = false } = validationResult;
  const ok = hasRun && errors.length === 0 && filled > 0 ? 1 : 0;
  const width = hasRun ? (errors.length ? Math.max(8, 100 - errors.length * 8) : Math.min(100, filled * 4)) : 0;
  return (
    <div>
      <div className="section-header">
        <h2>Validation</h2>
        {!hasRun ? <button className="btn btn-pri" onClick={onRunValidation} style={{ marginLeft: "auto", fontSize: 11 }}>Run Validation</button> : null}
      </div>
      <div className="card" style={{ overflow: "visible" }}>
        <div className="val-stats">
          <div className="vstat"><div className={`vsn ${ok ? "ok" : ""}`}>{ok}</div><div className="vsl">Ready</div></div>
          <div className="vstat"><div className="vsn er">{errors.length}</div><div className="vsl">Errors</div></div>
          <div className="vstat"><div className="vsn wn">{warnings.length}</div><div className="vsl">Warnings</div></div>
          <div className="vstat"><div className="vsn">{filled}</div><div className="vsl">Filled</div></div>
        </div>
        <div className="vpbar"><div className="vpfill" style={{ width: `${width}%` }} /></div>
        <div className="val-list">
          {!hasRun && <div className="vi wn"><span className="vi-icon">⚠</span><div>Click Run Validation to check mandatory fields and XSD constraints.</div></div>}
          {hasRun && filled > 0 && errors.length === 0 && <div className="vi ok"><span className="vi-icon">✓</span><div>Validation passed for the active inputs.</div></div>}
          {hasRun && filled === 0 && <div className="vi wn"><span className="vi-icon">⚠</span><div>No values were filled before validation.</div></div>}
          {errors.map((issue, i) => (
            <div className="vi er" key={`er-${i}`}>
              <span className="vi-icon">✕</span>
              <div><strong>{issue.label}</strong> — <code style={{ fontSize: 10 }}>{issue.path}</code>: {issue.message}</div>
            </div>
          ))}
          {warnings.map((issue, i) => (
            <div className="vi wn" key={`wn-${i}`}>
              <span className="vi-icon">⚠</span>
              <div><strong>{issue.label}</strong> — <code style={{ fontSize: 10 }}>{issue.path}</code>: {issue.message}</div>
            </div>
          ))}
          {hasRun && !xmlPreview && <div className="vi er"><span className="vi-icon">✕</span><div>No XML output available yet.</div></div>}
        </div>
        {hasRun && (
          <div style={{ padding: "0 14px 12px", display: "flex", justifyContent: "flex-end" }}>
            <button className="btn btn-pri" onClick={onRunValidation} style={{ fontSize: 11 }}>Re-run Validation</button>
          </div>
        )}
      </div>
    </div>
  );
}

// ── App ───────────────────────────────────────────────────────────────────────
export default function App() {
  const [catalog, setCatalog] = useState(null);
  const [selectedSpecId, setSelectedSpecId] = useState("");
  const [activeNav, setActiveNav] = useState("apphdr");
  const [activePreviewTab, setActivePreviewTab] = useState("full");
  const [previewWidth, setPreviewWidth] = useState(340);
  const [isResizingPreview, setIsResizingPreview] = useState(false);
  const [detail, setDetail] = useState({ schema: null });
  const [formState, setFormState] = useState({ values: {}, counts: {}, choices: {} });
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [bodyRawText, setBodyRawText] = useState("");
  const [appRawText, setAppRawText] = useState("");
  const [bodyRawStatus, setBodyRawStatus] = useState("Fill the form to generate XML");
  const [appRawStatus, setAppRawStatus] = useState("Fill the application header to generate XML");
  const [validationResult, setValidationResult] = useState({ hasRun: false, filled: 0, errors: [], warnings: [] });
  const contentRef = useRef(null);

  useEffect(() => {
    loadSpecIndex().then((data) => { setCatalog(data); setSelectedSpecId(data.specs[0]?.id || ""); }).catch((e) => setError(e.message));
  }, []);

  const selectedSpec = useMemo(() => catalog?.specs.find((s) => s.id === selectedSpecId) || null, [catalog, selectedSpecId]);

  useEffect(() => {
    if (!selectedSpec) return;
    Promise.all([loadTextAsset(selectedSpec.files.definition), loadTextAsset(selectedSpec.files.services), loadTextAsset(selectedSpec.files.xsd)])
      .then(([defText, svcText, xsdText]) => {
        setDetail({ definitionText: defText, servicesText: svcText, xsdText, schema: parseXsdSchema(xsdText) });
        setFormState((c) => ({
          ...c,
          values: { "Document.AppHdr.MsgDefIdr": selectedSpec.id, "meta.senderBic": c.values["meta.senderBic"] || "", "meta.receiverBic": c.values["meta.receiverBic"] || "" },
          counts: {}, choices: {},
        }));
      })
      .catch((e) => setError(e.message));
  }, [selectedSpec]);

  const xmlPreview = useMemo(() => (!selectedSpec || !detail.schema ? "" : buildXmlDocument(detail.schema, formState, selectedSpec)), [detail.schema, formState, selectedSpec]);
  const applicationHeaderXml = useMemo(() => buildApplicationHeaderXml(selectedSpec, formState), [selectedSpec, formState]);

  useEffect(() => { setBodyRawText(xmlPreview); setBodyRawStatus(xmlPreview ? "Generated from form state" : "Fill the form to generate XML"); }, [xmlPreview]);
  useEffect(() => { setAppRawText(applicationHeaderXml); setAppRawStatus(applicationHeaderXml ? "Generated from Application Header" : "Fill the application header form"); }, [applicationHeaderXml]);

  const clearAll = () => { setFormState({ values: {}, counts: {}, choices: {} }); setValidationResult({ hasRun: false, filled: 0, errors: [], warnings: [] }); };

  const runValidation = () => {
    const issues = [], visiblePaths = collectVisibleFieldPaths();
    const filled = Object.entries(formState.values).filter(([k, v]) => k !== "__raw_override" && Boolean(v)).length;
    if (detail.schema?.root) {
      const rootType = resolveType(detail.schema, detail.schema.root.type);
      for (const particle of rootType?.children || []) collectValidationIssuesFromParticle(detail.schema, particle, detail.schema.root.name, formState, issues, visiblePaths);
    }
    setValidationResult({ hasRun: true, filled, errors: issues.filter((i) => i.level === "error"), warnings: issues.filter((i) => i.level === "warning") });
    setActiveNav("val");
  };

  const copyXml = async () => {
    await navigator.clipboard.writeText(xmlPreview);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  const downloadXml = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([xmlPreview], { type: "application/xml;charset=utf-8" }));
    a.download = `${selectedSpec?.id || "message"}.xml`;
    a.click();
  };

  const onBodyRawChange = (raw) => {
    setBodyRawText(raw);
    const next = parseBodyXmlToState(raw, detail.schema, formState);
    if (!next) { setBodyRawStatus("⚠ XML syntax error or Document node not found"); return; }
    setFormState(next);
    setBodyRawStatus("✓ Body form updated from raw XML");
  };

  const onAppRawChange = (raw) => {
    setAppRawText(raw);
    const next = parseApplicationHeaderXmlToState(raw, formState);
    if (!next) { setAppRawStatus("⚠ XML syntax error or AppHdr node not found"); return; }
    setFormState(next);
    setAppRawStatus("✓ Application Header updated from raw XML");
  };

  // Preview tab content
  const previewContent = activePreviewTab === "full" ? bodyRawText : activePreviewTab === "apphdr" ? appRawText : "";
  const previewStatus = activePreviewTab === "full" ? bodyRawStatus : activePreviewTab === "apphdr" ? appRawStatus : "";
  const previewOnChange = activePreviewTab === "full" ? onBodyRawChange : activePreviewTab === "apphdr" ? onAppRawChange : () => {};
  const startPreviewResize = useCallback((event) => {
    event.preventDefault();
    setIsResizingPreview(true);
  }, []);

  useEffect(() => {
    if (!isResizingPreview) return undefined;

    const handleMove = (event) => {
      const contentRect = contentRef.current?.getBoundingClientRect();
      if (!contentRect) return;
      const nextWidth = contentRect.right - event.clientX;
      setPreviewWidth(Math.min(Math.max(nextWidth, 260), 680));
    };

    const handleUp = () => setIsResizingPreview(false);

    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    return () => {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [isResizingPreview]);

  return (
    <>
      {/* Top Bar */}
      <div className="topbar">
        <img className="topbar-logo" src={nxdLogo} alt="NXD" />
        <div className="topbar-divider" />
        <span className="topbar-title">NXT SWIFT Message Creator</span>
        <span className="topbar-sub">{selectedSpec?.definition.name || "MX Message"}</span>
        <div className="topbar-spec">
          <label>Message Type</label>
          <select value={selectedSpecId} onChange={(e) => setSelectedSpecId(e.target.value)}>
            {(catalog?.specs || []).map((s) => <option key={s.id} value={s.id}>{s.id}</option>)}
          </select>
        </div>
        <div className="topbar-acts">
          <button className="btn btn-ghost" onClick={clearAll}>Clear</button>
          <button className="btn btn-ghost" onClick={runValidation}>Validate</button>
          <button className="btn btn-grn" onClick={copyXml}>{copied ? "✓ Copied" : "Copy XML"}</button>
          <button className="btn btn-pri" onClick={downloadXml}>Download</button>
        </div>
      </div>

      {/* Shell */}
      <div className="shell">
        {/* Nav Rail */}
        <nav className="nav-rail">
          {NAV.filter((n) => n.id !== "ph").map((n) => (
            <button key={n.id} className={`nav-item ${activeNav === n.id ? "on" : ""}`} onClick={() => setActiveNav(n.id)} title={n.title}>
              <span className="ni-icon">{n.icon}</span>
              <span className="ni-label">{n.label}</span>
            </button>
          ))}
        </nav>

        {/* Content */}
        <div className="content" ref={contentRef}>
          {/* Form Area */}
          <div className="form-area">
            {error ? <div className="vi er" style={{ marginBottom: 12 }}><span className="vi-icon">✕</span><div>{error}</div></div> : null}

            {activeNav === "apphdr" && <ApplicationHeaderPanel selectedSpec={selectedSpec} formState={formState} setFormState={setFormState} />}
            {activeNav === "body" && detail.schema && <BodyPanel selectedSpec={selectedSpec} schema={detail.schema} formState={formState} setFormState={setFormState} />}
            {activeNav === "val" && <ValidationPanel xmlPreview={xmlPreview} validationResult={validationResult} onRunValidation={runValidation} />}
          </div>

          {/* Preview Pane */}
          <div
            className={`resize-handle ${isResizingPreview ? "dragging" : ""}`}
            onMouseDown={startPreviewResize}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize XML preview"
          />

          <div className="preview-pane" style={{ width: previewWidth }}>
            <div className="preview-toolbar">
              <span className="pt-title">XML Preview</span>
              <span className="pt-status" style={{ opacity: copied ? 1 : 0 }}>✓ copied</span>
            </div>
            <div className="preview-tabs">
              {[{ id: "full", label: "Full Message" }, { id: "apphdr", label: "App Header" }].map((t) => (
                <button key={t.id} className={`prev-tab ${activePreviewTab === t.id ? "on" : ""}`} onClick={() => setActivePreviewTab(t.id)}>{t.label}</button>
              ))}
            </div>
            <textarea
              className="preview-textarea"
              spellCheck="false"
              value={previewContent}
              onChange={(e) => previewOnChange(e.target.value)}
              placeholder="XML output appears here as you fill the form…"
            />
            <div className="preview-statusbar">{previewStatus}</div>
          </div>
        </div>
      </div>

      <div id="xml_out" style={{ display: "none" }}>{xmlEscape(xmlPreview)}</div>
    </>
  );
}
