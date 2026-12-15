import { cp, mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const dependencies = path.join(root, "node_modules");
const output = path.join(root, "public", "bank-import-assets");
const copy = async (input, relative) => {
  const target = path.join(output, relative);
  await mkdir(path.dirname(target), { recursive: true });
  await cp(path.join(dependencies, input), target, { recursive: true });
};

await copy("pdfjs-dist/build/pdf.worker.mjs", "pdf/pdf.worker.mjs");
for (const directory of ["cmaps", "standard_fonts", "iccs", "wasm"]) {
  await copy("pdfjs-dist/" + directory, "pdf/" + directory);
}
await copy("pdfjs-dist/LICENSE", "pdf/LICENSE");
await copy("tesseract.js/dist/worker.min.js", "ocr/worker.min.js");
await copy("tesseract.js/LICENSE.md", "ocr/LICENSE-TESSERACT.md");
const coreFiles = await readdir(path.join(dependencies, "tesseract.js-core"));
for (const file of coreFiles.filter((entry) => /^tesseract-core(?:-(?:simd|relaxedsimd))?-lstm\.wasm(?:\.js)?$/u.test(entry))) {
  await copy("tesseract.js-core/" + file, "ocr/core/" + file);
}
await copy("tesseract.js-core/LICENSE", "ocr/core/LICENSE");
await copy("@tesseract.js-data/fra/4.0.0_best_int/fra.traineddata.gz", "ocr/lang/fra.traineddata.gz");
await copy("@tesseract.js-data/fra/README.md", "ocr/lang/README.md");

const files = await readdir(output, { recursive: true, withFileTypes: true });
const lengths = await Promise.all(files.filter((file) => file.isFile()).map((file) => stat(path.join(file.parentPath, file.name))));
console.log("Bank import assets: " + lengths.reduce((bytes, file) => bytes + file.size, 0) + " bytes");
