import { protectedResourceMetadata } from "@/lib/oauth";
import { preflight } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = () => protectedResourceMetadata();
export const OPTIONS = () => preflight();
