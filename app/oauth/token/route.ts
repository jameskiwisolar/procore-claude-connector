import { token } from "@/lib/oauth";
import { preflight } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = (req: Request) => token(req);
export const OPTIONS = () => preflight();
