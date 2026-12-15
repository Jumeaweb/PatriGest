"use client";

import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy, PDFDocumentLoadingTask, RenderTask } from "pdfjs-dist/types/src/display/api";
import type { Evidence } from "./types";

export function PdfPreview({ file, page, pages, changePage, source }: {
  file: File; page: number; pages: number; changePage: (page: number) => void; source: Evidence | null;
}) {
  const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [failed, setFailed] = useState(false);
  const [drawn, setDrawn] = useState("");
  const [zoom, setZoom] = useState(100);
  const canvas = useRef<HTMLCanvasElement>(null);
  const zone = useRef<HTMLDivElement>(null);
  const key = page + "-" + zoom;
  useEffect(() => {
    let active = true;
    let task: PDFDocumentLoadingTask | undefined;
    void (async () => {
      const pdf = await import("pdfjs-dist");
      const data = await file.arrayBuffer();
      if (!active) return;
      pdf.GlobalWorkerOptions.workerSrc = "/bank-import-assets/pdf/pdf.worker.mjs";
      task = pdf.getDocument({
        data, enableXfa: false, stopAtErrors: true, verbosity: 0, maxImageSize: 24_000_000,
        cMapUrl: "/bank-import-assets/pdf/cmaps/", standardFontDataUrl: "/bank-import-assets/pdf/standard_fonts/",
        wasmUrl: "/bank-import-assets/pdf/wasm/", iccUrl: "/bank-import-assets/pdf/iccs/",
      });
      const value = await task.promise;
      if (active) setDocument(value);
    })().catch(() => { if (active) setFailed(true); });
    return () => { active = false; void task?.destroy().catch(() => undefined); };
  }, [file]);

  useEffect(() => {
    const target = canvas.current;
    if (!document || !target) return;
    let active = true;
    let render: RenderTask | undefined;
    let proxy: Awaited<ReturnType<PDFDocumentProxy["getPage"]>> | undefined;
    void (async () => {
      proxy = await document.getPage(page);
      if (!active) return;
      const base = proxy.getViewport({ scale: 1 });
      const scale = Math.min(1.7 * zoom / 100, 4096 / Math.max(base.width, base.height), Math.sqrt(12_000_000 / (base.width * base.height)));
      const viewport = proxy.getViewport({ scale });
      target.width = Math.max(1, Math.floor(viewport.width));
      target.height = Math.max(1, Math.floor(viewport.height));
      const context = target.getContext("2d");
      if (!context) throw Error();
      render = proxy.render({ canvas: target, canvasContext: context, viewport, annotationMode: 0 });
      await render.promise;
      if (active) setDrawn(key);
    })().catch(() => { if (active) setFailed(true); });
    return () => {
      active = false;
      render?.cancel();
      if (render) void render.promise.catch(() => undefined).finally(() => proxy?.cleanup());
      else proxy?.cleanup();
    };
  }, [document, page, zoom, key]);

  useEffect(() => {
    if (source && zone.current && drawn === key) zone.current.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [source, drawn, key]);

  return <section aria-label="PDF original" className="min-w-0 rounded-xl border border-slate-200 bg-white p-3">
    <h3 className="font-bold">PDF original</h3>
    <div className="my-2 flex flex-wrap items-center gap-2 text-sm">
      <button type="button" className="button button-secondary" disabled={page <= 1} onClick={() => changePage(page - 1)} aria-label="Page précédente">←</button>
      <span aria-live="polite">Page {page} / {pages}</span>
      <button type="button" className="button button-secondary" disabled={page >= pages} onClick={() => changePage(page + 1)} aria-label="Page suivante">→</button>
      <label className="flex items-center gap-2">Zoom
        <select className="auth-input" value={zoom} onChange={(event) => setZoom(Number(event.target.value))}>
          {[75, 100, 125, 150, 200].map((value) => <option key={value} value={value}>{value} %</option>)}
        </select>
      </label>
    </div>
    {failed && <p role="alert" className="text-sm text-red-800">L’affichage du PDF a échoué. Fermez puis relancez l’analyse pour réessayer.</p>}
    <div className="max-h-[55vh] overflow-auto rounded-md bg-slate-100 p-1 sm:p-2">
      <div className="relative mx-auto" style={{ width: zoom + "%" }} aria-busy={drawn !== key}>
        <canvas aria-label={"Page " + page + " du PDF"} ref={canvas} className="block h-auto w-full bg-white" />
        {source && source.page === page && drawn === key && <div ref={zone} role="img" aria-label="Zone source sélectionnée" className="pointer-events-none absolute border-2 border-amber-600 bg-amber-300/25"
          style={{ left: source.left * 100 + "%", top: source.top * 100 + "%", width: Math.max(0.5, (source.right - source.left) * 100) + "%", height: Math.max(0.5, (source.bottom - source.top) * 100) + "%" }} />}
      </div>
    </div>
  </section>;
}
