import { authServerMetadata } from "@/lib/oauth";
import { preflight } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const GET = () => authServerMetadata();
export const OPTIONS = () => preflight();
