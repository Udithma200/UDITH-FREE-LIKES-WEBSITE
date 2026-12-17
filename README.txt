# UDITH FREE LIKES — Cloudflare Workers + D1

## Included
- `public/index.html` — the website UI
- `src/index.js` — Worker API proxy and daily-claim enforcement
- `schema.sql` — D1 table
- `wrangler.toml` — Cloudflare deployment configuration

## Before deployment
1. The API key that was pasted into chat should be considered exposed. Ask the likes API provider for a replacement key before putting this live.
2. Install Node.js and Wrangler:
   `npm install -g wrangler`
3. Log in:
   `wrangler login`
4. Create the D1 database:
   `wrangler d1 create udith-free-likes-db`
5. Copy the `database_id` from the command output into `wrangler.toml`, replacing `PASTE_YOUR_D1_DATABASE_ID_HERE`.
6. Create the table:
   `wrangler d1 execute udith-free-likes-db --remote --file=./schema.sql`
7. Add the new API key as a Worker secret (do not put it in HTML or source files):
   `wrangler secret put FREE_LIKES_API_KEY`
8. Deploy:
   `wrangler deploy`

## Important API response check
The Worker only saves a claim when the provider returns HTTP success AND a recognizable success response (`success: true`, a success-like `status`, or a plain-text success message). If the provider uses a different response shape, share a redacted sample response (remove the API key and any private details) so this check can be adjusted before launch.

## Limits
- Maximum 15 successful/reserved unique UID claims per service day.
- One claim per UID per service day.
- Service day resets at 01:30 Asia/Colombo (Sri Lanka time).
- Failed provider requests release the reserved UID/day slot.

## Notes
This starter project serves the static site from Cloudflare Workers Assets and handles `POST /api/send` in the Worker. It is configured for the Singapore (SG) server only.


## Displaying the provider's actual result
The page now displays the provider response returned by the Worker in an `API RESPONSE` area. JSON is formatted as text (not interpreted as HTML). The Worker returns the provider payload for both confirmed success and provider-declared failure. It does not invent a likes count.


## Likes result card
The page now shows only Old Likes, Likes Added, and New Likes. The Worker looks for common field names in the provider JSON, including old_likes / likes_before, likes_added / sent_likes, and new_likes / likes_after. If the provider uses different property names or a different response structure, provide a real sample response with private data and the API key removed so the aliases can be mapped exactly.
