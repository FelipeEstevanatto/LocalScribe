# Documents and privacy

Metadata inspection, OCR and redaction, PDF tools, checksums, and batch metadata stripping.

## Documents & privacy

**Metadata viewer** is the default tab. Drop any file to see a page preview, filesystem details, detected type and magic bytes, **MD5 / SHA-1 / SHA-256 / SHA-512 / CRC32 / Adler32** checksums, head bytes and ASCII preview, EXIF camera settings, GPS, XMP, IPTC, ICC, PNG headers, PDF Info and XMP streams, fingerprints, linearization/form/signature flags, PDF version and page count, ExifTool-style tags, and audio/video stream details. The **Viewer**, **ExifTool**, **JSON**, and **file(1)** tabs expose the same data at different levels of detail; embedded EXIF thumbnails can be recovered. The page links to [exif.tools](https://exif.tools/) for comparison, but all parsing and checksumming happens locally. Image tools add optimize, invert, flip, rotate, strip, resize/convert, remove-background, and thumbnail recovery; PDF tools add page viewing, flatten/repair, page-image extraction, link extraction, and password unlock/lock (AES-256); DOCX files get a plain-text Word viewer.

**OCR & redaction** renders images and PDF pages locally, detects text with the same PP-OCR model used by Vision studio, and turns every detected line into a checkbox. **Select PII** looks for emails, phone numbers, card/account numbers, and labelled identifiers. You can also drag custom redaction boxes over the page. The redacted output is a new PNG or a new PDF built from the redacted page images, so the original text layer and metadata are gone. The extracted OCR text can be copied or downloaded as TXT.

**Metadata & privacy** accepts a batch of images, audio, video, and PDFs. It strips image metadata through canvas re-encoding, media metadata through a local FFmpeg stream copy with `-map_metadata -1`, and PDF metadata through pdf-lib. It can compute SHA-256 checksums, rename outputs from a `{name}` / `{index}` pattern, and download the results as a ZIP with a checksums file. Files never leave the tab.

The exif.tools gene-symbol Excel suite (Gene Excel Updater, Escape Excel, Gene Updater) is a separate bioinformatics application for XLSX/ODS package repair and HGNC symbol migration. It is not reimplemented here; the Documents view links to it alongside the other external exif.tools resources. PDF.CAB also remains an external link.
