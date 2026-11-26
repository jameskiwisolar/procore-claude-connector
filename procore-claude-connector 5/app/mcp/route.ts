import { handleMcp } from "@/lib/mcp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const GET = (req: Request) => handleMcp(req);
export const POST = (req: Request) => handleMcp(req);
export const DELETE = (req: Request) => handleMcp(req);
export const OPTIONS = (req: Request) => handleMcp(req);
