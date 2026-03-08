import { ZodTypeAny, z } from "zod";

export function jsonError(status: number, code: string, message: string): Response {
  return new Response(
    JSON.stringify({
      error: {
        code,
        message,
      },
    }),
    {
      status,
      headers: {
        "content-type": "application/json",
      },
    },
  );
}

export async function parseJson<T extends ZodTypeAny>(request: Request, schema: T): Promise<z.infer<T>> {
  const raw = await request.json();
  return schema.parse(raw);
}

export function isMutatingMethod(method: string): boolean {
  return method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
}
