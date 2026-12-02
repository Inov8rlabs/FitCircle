import { NextResponse } from 'next/server';

const NO_STORE = { 'Cache-Control': 'private, no-store' };

export function mobileOk(data: unknown, startTime: number) {
  return NextResponse.json({ success: true, data, error: null, meta: { requestTime: Date.now() - startTime } }, { headers: NO_STORE });
}

export function mobileFail(code: string, message: string, status: number) {
  return NextResponse.json(
    { success: false, data: null, error: { code, message, details: {}, timestamp: new Date().toISOString() }, meta: null },
    { status, headers: NO_STORE }
  );
}
