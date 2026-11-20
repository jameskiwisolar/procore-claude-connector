import { register } from "@/lib/oauth";
import { preflight } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = (req: Request) => register(req);
export const OPTIONS = () => preflight();
