import { NextResponse } from 'next/server';
import { keepToken } from '@/lib/autoLogin';

export async function POST(request: Request) {
  try {
    const clientId = process.env.DHAN_CLIENT_ID;
    const pin = process.env.DHAN_MPIN;
    const { totp } = await request.json();

    if (!totp) return NextResponse.json({ error: 'TOTP Missing' }, { status: 401 });
    if (!clientId || !pin) return NextResponse.json({ error: 'Auth Missing' }, { status: 401 });
    const response = await fetch(`https://auth.dhan.co/app/generateAccessToken?dhanClientId=${clientId}&pin=${pin}&totp=${totp}`, {
      method: 'POST',
      // headers: {
      //   'access-token': token,
      //   //   'client-id': clientId,
      //   'Content-Type': 'application/json',
      // },
      // body: JSON.stringify(payload),
    });
    const results = await response.json();
    // console.log(results)

    // (23 Dec 2026) kept for the day, so the 08:45 auto-login does not log in again over it
    if (results.accessToken) keepToken(results.accessToken);
    return NextResponse.json({ token: results.accessToken });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}