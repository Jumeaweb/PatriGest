type DocumentUploadOptions = {
  maxFileSize: number;
  sizeError: string;
  fallbackError: string;
};

export async function uploadDocument(endpoint: string, form: FormData, options: DocumentUploadOptions) {
  const file = form.get("file");
  if (file && typeof file !== "string" && file.size > options.maxFileSize) {
    throw new Error(options.sizeError);
  }

  const result = await requestDocumentUpload(endpoint, { body: form }, options.fallbackError);
  return typeof result.message === "string" ? result.message.trim() : "";
}

export async function requestDocumentUpload(endpoint: string, init: RequestInit, fallbackError: string): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(endpoint, { ...init, method: "POST" });
  } catch {
    throw new Error("La connexion a été interrompue. Vérifiez si le document a été enregistré avant de réessayer.");
  }

  if (response.status === 413) {
    throw new Error("L’hébergement a refusé la taille de l’envoi. Réessayez avec un fichier plus léger.");
  }

  const httpError = response.ok ? null : fallbackError;
  const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  const result: unknown = contentType === "application/json" || contentType?.endsWith("+json")
    ? await response.json().catch(() => null)
    : null;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error(httpError ?? "L’enregistrement n’a pas pu être confirmé. Vérifiez le document courant avant de réessayer.");
  }

  const message = "message" in result && typeof result.message === "string" ? result.message.trim() : "";
  if (httpError) throw new Error(message || httpError);
  return result as Record<string, unknown>;
}
