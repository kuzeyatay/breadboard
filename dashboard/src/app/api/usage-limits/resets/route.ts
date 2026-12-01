import { NextResponse } from 'next/server';
import { resolveChatmockBaseUrl } from '@/lib/chatmock-server';
import { consumeChatgptReset, readChatgptResets } from '@/lib/chatgpt-resets';
import { requireUserId, RouteError, routeErrorResponse } from '@/lib/server-auth';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, max-age=0, must-revalidate',
  Pragma: 'no-cache',
  Expires: '0',
};

/** Every signed-in ChatGPT account's banked resets. Reading costs no quota. */
export async function GET(request: Request) {
  try {
    await requireUserId();
    const { baseURL } = resolveChatmockBaseUrl(request);
    return NextResponse.json(await readChatgptResets(baseURL), { headers: NO_STORE_HEADERS });
  } catch (error) {
    if (error instanceof RouteError) return routeErrorResponse(error);
    return NextResponse.json(
      { available: false, accounts: [], error: 'Could not read resets.' },
      { status: 502, headers: NO_STORE_HEADERS },
    );
  }
}

/** Spend one reset: `{ account, requestId, creditId? }`. */
export async function POST(request: Request) {
  try {
    await requireUserId();
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const account = typeof body?.account === 'string' ? body.account.trim() : '';
    const requestId = typeof body?.requestId === 'string' ? body.requestId.trim() : '';
    const creditId = typeof body?.creditId === 'string' ? body.creditId.trim() : '';
    if (!account || !requestId) {
      return NextResponse.json(
        { consumed: false, outcome: 'error', error: 'Choose the account whose reset to use.' },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }
    const { baseURL } = resolveChatmockBaseUrl(request);
    const { status, result } = await consumeChatgptReset(baseURL, account, {
      requestId,
      ...(creditId ? { creditId } : {}),
    });
    return NextResponse.json(result, { status, headers: NO_STORE_HEADERS });
  } catch (error) {
    if (error instanceof RouteError) return routeErrorResponse(error);
    return NextResponse.json(
      { consumed: false, outcome: 'error', error: 'Could not use the reset.' },
      { status: 502, headers: NO_STORE_HEADERS },
    );
  }
}
