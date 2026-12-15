# Proposed change: tracking parameters for the "Photo food log" ChatGPT campaign

Status: proposal, not applied (2026-12-15). Needs an Ads Manager edit by the account owner. Nothing here changes spend or targeting.

## Why

- **The gap:** on Dec 15 the Photo campaign's tracking-parameters field in Ads Manager was **empty**. New Year's had `utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_newyear` plus `utm_content`.
- **What the landing page now needs:** after the landing-page change deploys, a visit gets the ChatGPT campaign App Store link (`ct=chatgpt_photofoodlog`) and is counted as a ChatGPT-tagged visit **only** when its URL has exactly those three UTMs for its own campaign. Nothing assumes ChatGPT from the page path alone.
- **The consequence:** without the parameters, every Photo click would be treated as untagged and sent to the plain App Store link. Apple would then have no `ct` for Photo downloads.

## Exact parameters

In Ads Manager → Photo food log → tracking parameters (OpenAI's `query_string_template`):

```
utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_photofoodlog&utm_content={ad_id}
```

- `utm_source=chatgpt`, `utm_medium=cpc`: the same values New Year uses.
- `utm_campaign=chatgpt_photofoodlog`: must match the App Store Connect token generated on Dec 15, character for character. Lower case, no spaces. The old `chatgpt_foodlog` would be treated as untagged.
- `utm_content={ad_id}`: optional. The landing page doesn't use it for the tagging decision. In local tests, it never appeared in Amplitude payloads or in what the page hands to Vercel. Not verified: Vercel's hosted script, and what the OpenAI pixel sends with marketing consent. It only helps when reading the raw URL in OpenAI's own reporting. Leave it out if you prefer.

**Which level:** set it at the **campaign** level (or on each ad), not the account level. OpenAI applies the most specific level: Account < Campaign < Ad group < Ad. An account-wide template would also apply to New Year and future campaigns with the wrong campaign value.

## Order of operations

1. **Add the parameters in Ads Manager** (owner).
2. **Check that a Photo click arrives tagged.**
   - Tag check: Ads Manager's ad preview, if it opens the final URL, must show the parameters.
   - Before the landing deploy: the URL itself must carry the three UTMs. The live page doesn't yet count tagged visits.
   - After the landing deploy: Vercel Web Analytics → Events:
     - `Store Tap` shows `campaign=chatgpt_photofoodlog` for every tap on the Photo page (that's the page's token, tagged or not);
     - `tagged=true` appears only on taps made with analytics consent;
     - `Ad Landing View` (`tagged=true`) only for visits with analytics consent.
   - These show tagged *visits*. A shared or revisited tagged link counts too, so they are not ad clicks; keep Ads Manager's clicks separate.
   - On an iPhone with analytics accepted, the App Store button links to `…?pt=128939460&ct=chatgpt_photofoodlog&mt=8`. Without consent it stays the untagged listing, by design. See CHATGPT_ADS_IOS_MEASUREMENT.md §2.
3. **Then deploy the landing-page change.**
   - Deploying first: Photo's real clicks would go to the plain App Store link until step 1 is done.
   - Doing step 1 first is harmless today: the current live page ignores the extra UTMs and still uses `ct=chatgpt_foodlog`.
4. **After the deploy:**
   - Open `https://fitcircle.ai/photo-food-log?utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_photofoodlog` and confirm the App Store button links to `https://apps.apple.com/app/apple-store/id6811432467?pt=128939460&ct=chatgpt_photofoodlog&mt=8`.
   - Open the page without the query and confirm the link is `https://apps.apple.com/app/id6811432467`.

New Year needs no change. Its confirmed parameters already match (`utm_campaign=chatgpt_newyear`).

## Token history for Photo

| When | `ct` on Photo App Store links |
|---|---|
| Dec 14 (launch) until the landing deploy | `chatgpt_foodlog` (every visit, tagged or not) |
| After the landing deploy, with parameters set | `chatgpt_photofoodlog` (ChatGPT-tagged visits only) |

Read both tokens in App Store Connect for Photo's whole flight. Apple's thresholds apply to each token separately (CHATGPT_ADS_IOS_MEASUREMENT.md §3).
