import { z } from "zod";
import { SHAREPOINT_HOST } from "@/lib/entra";

/**
 * Thin proxy for SharePoint REST calls. SharePoint Online does not send CORS headers
 * for arbitrary SPA origins, so version cleanup, version limits, restore and recycle bin calls
 * are forwarded from here. The caller's token (user or app) is passed through – nothing is stored.
 */

const BodySchema = z.object({
  siteUrl: z.url(),
  path: z.string().startsWith("/_api/").max(2000),
  method: z.enum(["GET", "POST", "MERGE"]),
  body: z.record(z.string(), z.unknown()).optional(),
});

const ALLOWED_HOST = SHAREPOINT_HOST;

/** Updates are only allowed for the version settings of a library. */
const MERGE_TARGET = /^\/_api\/web\/lists\(guid'[0-9a-f-]{36}'\)$/i;
const MergeBodySchema = z.strictObject({
  EnableVersioning: z.boolean().optional(),
  MajorVersionLimit: z.number().int().min(100).max(50000).optional(),
});

/** -1 = "not used in this mode" (as SharePoint's own tools send it) */
const unused = z.literal(-1);
const versionCount = z.number().int().min(1).max(50000);
/** SharePoint never trims versions younger than 30 days by age */
const days = z.number().int().min(30).max(36500);

/**
 * Calls with a body besides MERGE: only the site-wide version management, each with its exact parameters.
 * Trim jobs delete permanently – the modes and limits are checked here, not only in the app.
 */
const POST_BODIES: [RegExp, z.ZodType][] = [
  [
    /^\/_api\/site\/StartDeleteFileVersionsByMode$/i,
    z.strictObject({
      batchDeleteParameters: z.union([
        // 0 = DeleteOlderThanDays
        z.strictObject({ BatchDeleteMode: z.literal(0), DeleteOlderThanDays: days, MajorVersionLimit: unused, MajorWithMinorVersionsLimit: unused }),
        // 1 = CountLimits
        z
          .strictObject({
            BatchDeleteMode: z.literal(1),
            DeleteOlderThanDays: unused,
            MajorVersionLimit: versionCount,
            MajorWithMinorVersionsLimit: z.number().int().min(0).max(50000),
          })
          .refine((p) => p.MajorWithMinorVersionsLimit <= p.MajorVersionLimit),
        // 2 = AutomaticTrim
        z.strictObject({ BatchDeleteMode: z.literal(2), DeleteOlderThanDays: unused, MajorVersionLimit: unused, MajorWithMinorVersionsLimit: unused }),
      ]),
    }),
  ],
  [
    /^\/_api\/site\/StartSetVersionPolicyForDocLibs$/i,
    z.union([
      z.strictObject({ enableAutoTrim: z.literal(true), majorVersionLimit: unused, majorWithMinorVersionsLimit: unused, expireAfterDays: unused }),
      z.strictObject({
        enableAutoTrim: z.literal(false),
        majorVersionLimit: versionCount,
        majorWithMinorVersionsLimit: z.number().int().min(0).max(50000),
        // 0 = versions never expire by age
        expireAfterDays: z.union([z.literal(0), days]),
      }),
    ]),
  ],
  [/^\/_api\/site\/VersionPolicyForNewLibrariesTemplate\/SetExpireAfter$/i, z.strictObject({ majorVersionLimit: versionCount, expireAfterDays: days })],
  [/^\/_api\/site\/VersionPolicyForNewLibrariesTemplate\/SetNoExpiration$/i, z.strictObject({ majorVersionLimit: versionCount })],
];

export async function POST(request: Request) {
  const auth = request.headers.get("authorization");
  if (!auth?.startsWith("Bearer ")) return Response.json({ error: "Kein Token." }, { status: 401 });

  const parsed = BodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Ungültige Anfrage." }, { status: 400 });

  const { siteUrl, path, method, body } = parsed.data;
  const site = new URL(siteUrl);
  const route = path.split("?")[0];
  if (site.protocol !== "https:" || !ALLOWED_HOST.test(site.hostname) || route.includes("..") || path.includes("://")) {
    return Response.json({ error: "Ziel nicht erlaubt." }, { status: 400 });
  }

  let payload: string | undefined;
  if (method === "MERGE") {
    const merge = MergeBodySchema.safeParse(body);
    if (!MERGE_TARGET.test(path) || !merge.success) return Response.json({ error: "Änderung nicht erlaubt." }, { status: 400 });
    payload = JSON.stringify(merge.data);
  } else if (body) {
    const schema = method === "POST" ? POST_BODIES.find(([target]) => target.test(path))?.[1] : undefined;
    const checked = schema?.safeParse(body);
    if (!checked?.success) return Response.json({ error: "Ungültige Anfrage." }, { status: 400 });
    payload = JSON.stringify(checked.data);
  }

  const target = `${site.origin}${site.pathname.replace(/\/$/, "")}${path}`;
  const res = await fetch(target, {
    method: method === "GET" ? "GET" : "POST",
    headers: {
      Authorization: auth,
      Accept: "application/json;odata=nometadata",
      ...(method === "POST" ? (payload ? { "Content-Type": "application/json;odata=nometadata" } : { "Content-Length": "0" }) : {}),
      ...(method === "MERGE"
        ? { "Content-Type": "application/json;odata=nometadata", "X-HTTP-Method": "MERGE", "IF-MATCH": "*" }
        : {}),
    },
    body: payload,
    cache: "no-store",
  });

  const text = await res.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text.slice(0, 500) };
  }

  if (!res.ok) {
    const err = data as { "odata.error"?: { message?: { value?: string } }; error?: { message?: string | { value?: string } } };
    const raw = err["odata.error"]?.message?.value ?? err.error?.message;
    const message = typeof raw === "string" ? raw : raw?.value;
    return Response.json({ error: message ?? `SharePoint antwortete mit HTTP ${res.status}` }, { status: res.status });
  }
  return Response.json(data);
}
