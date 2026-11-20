import { procoreCallback } from "@/lib/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = (req: Request) => procoreCallback(req);
