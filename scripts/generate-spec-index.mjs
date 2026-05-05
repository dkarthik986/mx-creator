import fs from "node:fs";
import path from "node:path";

const workspaceRoot = process.cwd();
const specsRoot = path.join(workspaceRoot, "specs");
const publicSpecsRoot = path.join(workspaceRoot, "public", "specs");
const outputFile = path.join(publicSpecsRoot, "index.json");

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readText(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

function firstMatch(text, regex) {
  const match = text.match(regex);
  return match ? match[1].trim() : "";
}

function allMatches(text, regex) {
  return [...text.matchAll(regex)].map((match) => match[1].trim());
}

function normalizeWhitespace(value) {
  return value.replace(/\r/g, "").replace(/\s+\n/g, "\n").replace(/[ \t]+/g, " ").trim();
}

function copyDir(source, target) {
  ensureDir(target);
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const srcPath = path.join(source, entry.name);
    const dstPath = path.join(target, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function summarizeXsd(xsdText) {
  return {
    targetNamespace: firstMatch(xsdText, /targetNamespace="([^"]+)"/),
    rootElements: allMatches(xsdText, /<xs:element\s+name="([^"]+)"\s+type="[^"]+"\s*\/>/g),
    complexTypeCount: (xsdText.match(/<xs:complexType\b/g) || []).length,
    simpleTypeCount: (xsdText.match(/<xs:simpleType\b/g) || []).length,
    choiceCount: (xsdText.match(/<xs:choice\b/g) || []).length,
    sequenceCount: (xsdText.match(/<xs:sequence\b/g) || []).length,
  };
}

function summarizeDefinition(xmlText) {
  return {
    messageTypeId: firstMatch(xmlText, /<message-type id="([^"]+)">/),
    baseMessageDefinitionId: firstMatch(xmlText, /<base-message-definition id="([^"]+)">/),
    name: firstMatch(xmlText, /<base-message-definition[\s\S]*?<name>([\s\S]*?)<\/name>/),
    namespace: firstMatch(xmlText, /<namespace>([\s\S]*?)<\/namespace>/),
    description: normalizeWhitespace(
      firstMatch(xmlText, /<base-message-definition[\s\S]*?<description>([\s\S]*?)<\/description>/),
    ),
  };
}

function summarizeServices(xmlText) {
  return {
    releaseId: firstMatch(xmlText, /<release-info id="([^"]+)">/),
    version: firstMatch(xmlText, /<version>([^<]+)<\/version>/),
    vendor: firstMatch(xmlText, /<vendor>([^<]+)<\/vendor>/),
    releaseDate: firstMatch(xmlText, /<release-date>([^<]+)<\/release-date>/),
    apis: [...xmlText.matchAll(/<api>([^<]+)<\/api>/g)].map((match) => match[1].trim()),
    artefacts: [...xmlText.matchAll(/<artefact id="([^"]+)">[\s\S]*?<location>([^<]+)<\/location>/g)].map(
      (match) => ({
        id: match[1].trim(),
        location: match[2].trim(),
      }),
    ),
  };
}

function collectSpecs() {
  const folders = fs
    .readdirSync(specsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const specs = [];
  for (const folder of folders) {
    const folderPath = path.join(specsRoot, folder);
    const definitionPath = path.join(folderPath, "usa-definitions.xml");
    const servicesPath = path.join(folderPath, "usa-services.xml");
    const xsdDocDir = path.join(folderPath, "XSD", "DOC");
    const xsdFileName = fs.readdirSync(xsdDocDir).find((name) => name.endsWith(".xsd"));
    const xsdPath = path.join(xsdDocDir, xsdFileName);

    const definitionText = readText(definitionPath);
    const servicesText = readText(servicesPath);
    const xsdText = readText(xsdPath);

    specs.push({
      id: folder,
      label: folder.replace(/-/g, " "),
      folder,
      files: {
        definition: `specs/${folder}/usa-definitions.xml`,
        services: `specs/${folder}/usa-services.xml`,
        xsd: `specs/${folder}/XSD/DOC/${xsdFileName}`,
      },
      definition: summarizeDefinition(definitionText),
      services: summarizeServices(servicesText),
      xsd: summarizeXsd(xsdText),
    });
  }

  return specs;
}

ensureDir(publicSpecsRoot);
copyDir(specsRoot, publicSpecsRoot);

const specs = collectSpecs();
fs.writeFileSync(
  outputFile,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      count: specs.length,
      specs,
    },
    null,
    2,
  ),
);

console.log(`Generated ${specs.length} spec entries at ${outputFile}`);
