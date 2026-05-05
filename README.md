# MX Message Creator

React frontend for exploring and composing SWIFT FINplus `pacs.*` MX messages from the extracted specification zip.

## What this app does

- Loads every extracted `pacs` variant from `public/specs/index.json`
- Reads the copied `usa-definitions.xml`, `usa-services.xml`, and XSD assets
- Builds a schema-driven form from the selected XSD root element
- Generates a live XML preview from the current form state
- Exposes the raw definition, service, and XSD files in the UI for inspection

## Source inputs

The metadata is generated from the extracted archive under [specs](D:/a-mx-creator/specs).

I found:

- `25` message-spec folders
- `50` XML files
- `25` XSD files
- No separate UML/image/PDF files in the archive

## Commands

```bash
npm install
npm run generate:specs
npm run dev
```

Production build:

```bash
npm run build
```

## Key files

- [src/App.jsx](D:/a-mx-creator/src/App.jsx)
- [src/lib/xsdParser.js](D:/a-mx-creator/src/lib/xsdParser.js)
- [src/lib/xmlBuilder.js](D:/a-mx-creator/src/lib/xmlBuilder.js)
- [scripts/generate-spec-index.mjs](D:/a-mx-creator/scripts/generate-spec-index.mjs)

## Notes

- The form renderer is generic and schema-driven, so it is designed to scale across the `pacs` series rather than hardcoding one HTML form per message.
- Some advanced ISO 20022 modeling patterns are represented in a simplified way in the first pass, especially large choice groups and repeated branches.
