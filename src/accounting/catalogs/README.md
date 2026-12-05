# Catálogos de plan de cuentas (R6)

Aquí se colocan, versionados y revisados, los catálogos instalables del plan
contable. **El sistema no descarga ni inventa catálogos**: la instalación solo
lee archivos de esta carpeta listados en `index.json`.

## Formato

`index.json`:

```json
{
  "catalogs": [
    {
      "version": "PCGE-2019-L3",
      "file": "pcge-2019-l3.json",
      "sha256": "<sha256 del archivo>"
    }
  ]
}
```

Archivo de catálogo:

```json
{
  "version": "PCGE-2019-L3",
  "source": {
    "title": "Plan Contable General Empresarial Modificado 2019",
    "resolution": "Resolución N.º 002-2019-EF/30",
    "url": "<URL oficial del MEF>",
    "retrievedAt": "YYYY-MM-DD"
  },
  "accounts": [
    {
      "code": "10",
      "name": "<denominación oficial>",
      "type": "ASSET",
      "normalBalance": "DEBIT",
      "statementSection": "CURRENT_ASSET",
      "cashFlowCategory": null,
      "postable": false
    }
  ]
}
```

Reglas: códigos únicos; el padre de un código es su prefijo más largo presente
en el catálogo; las denominaciones y códigos deben copiarse del documento
oficial del MEF (nunca de memoria). `statementSection`/`cashFlowCategory` son
opcionales: lo que no esté definido por el contador queda sin clasificar.

**Estado actual:** incluye (elementos 0 a 8; sin elemento 9 ni cuenta 87, ver `docs/r6-accounting-general-api.md`) `PCGE-2019-L3` (PCGE Modificado 2019, MEF; Resolución N.° 002-2019-EF/30), copiado del PDF oficial publicado en gob.pe. El PCGE 2026 (vigente desde 2028) no está incluido. Los archivos de esta carpeta no deben reformatearse (el checksum se verifica al leer).
