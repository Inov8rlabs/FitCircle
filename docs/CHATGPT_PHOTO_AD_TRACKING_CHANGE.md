# "Photo food log" ChatGPT campaign: tracking parameters and the landing-page alias

Status (2026-12-16): fixed in code (landing-page alias, branch `fix/chatgpt-photo-utm-alias`), **not deployed**. No Ads Manager change is needed. This replaces the Dec 15 proposal, which assumed Photo had no tracking parameters.

## What the live ads actually send

Read from OpenAI's API through the Ads Console sync (`ad_entities.raw → landing_page_configuration.query_string_template`, synced 2026-12-16 10:20 ET):

| Campaign | Level | Template (`utm_content` value omitted) |
|---|---|---|
| Photo food log (iPhone) | campaign | `utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_foodlog&utm_content=…` |
| Photo food log (iPhone) | ad group | same as the campaign |
| Photo food log (iPhone) | ad "Log meals with a photo" | none at this level: inherits the ad group's |
| New Year | ad group and ad | `utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_newyear&utm_content=…` |

OpenAI applies the most specific level that has a template (Account < Campaign < Ad group < Ad). So Photo clicks are **expected** to arrive with `utm_campaign=chatgpt_foodlog`. The "empty" tracking field seen in Ads Manager on Dec 15 matches the Photo **ad** level, which has no template of its own and inherits.

**What is established vs. not:**
- **Established:** the synced template (above) and the deployed code (763afd33) do not match.
- **Not observed:** an actual Photo click's query string. I did not click a live ad. Vercel logs don't record query strings, and no consented Photo visit reached the tagged events. So we don't know which UTMs real clicks carried, or whether OpenAI appended the template on every click.

## The mismatch, and the fix

- **Deployed landing page (763afd33):** a Photo visit is ChatGPT-tagged only with `utm_campaign=chatgpt_photofoodlog`, the App Store Connect token generated on Dec 15.
  - **If** a Photo click arrives with the template's `chatgpt_foodlog`, the deployed page treats it as **untagged**: no campaign App Store link, and no tagged `Ad Landing View` or `Store Tap`.
  - How many real clicks arrived that way is not known (see "Not observed" above).
  - New Year's template matches its page and is unaffected.
- **Fix (local, not deployed):** `utmCampaignAliases: ['chatgpt_foodlog']` on the Photo page (`lib/ad-landing/campaigns.ts`). A visit with `utm_source=chatgpt`, `utm_medium=cpc` and `utm_campaign=chatgpt_foodlog` is now tagged as Photo:
  - Analytics records the canonical `chatgpt_photofoodlog`, never the alias.
  - With analytics consent, the App Store link uses `ct=chatgpt_photofoodlog`.
  - Matching is exact and case-sensitive. `Chatgpt_foodlog`, `chatgpt_foodlog2`, `chatgpt_food` and encoded variants stay untagged.
  - Source and medium must still match exactly.
  - The path alone never tags.
  - Each accepted value belongs to one page only (tested).
- **Why an alias, not an Ads Manager edit:** it keeps the live ads unchanged: no re-review, no learning reset, no spend or targeting change. OpenAI's reports keep their history under one value.

## Optional later cleanup (needs the account owner; not recommended now)

To retire the alias, change Photo's campaign-level and ad-group-level templates to `utm_campaign=chatgpt_photofoodlog`, keeping source, medium and content. Keep the alias for at least a week after that, for ChatGPT conversations and shared links that still carry the old value.

## Token history for Photo (read both in App Store Connect)

| When | `ct` on Photo App Store links |
|---|---|
| Dec 14 launch → landing deploy 763afd33 (Dec 15) | `chatgpt_foodlog`, every visit, tagged or not |
| 763afd33 → alias deploy | **none** for visits arriving with `chatgpt_foodlog` (expected from the template, not observed); `chatgpt_photofoodlog` only for a consented visit that arrived with exactly that value |
| After the alias deploys | `chatgpt_photofoodlog`, ChatGPT-tagged visits with analytics consent only |

Apple's thresholds apply to each token separately (CHATGPT_ADS_IOS_MEASUREMENT.md §3). A tagged visit is not proof of an ad click: shared or repeat links with the same UTMs and consent get the same token.

## Checks after the alias deploys

Open each URL in a private window (it starts with no consent):

1. `https://fitcircle.ai/photo-food-log?utm_source=chatgpt&utm_medium=cpc&utm_campaign=chatgpt_foodlog`
   - Before accepting analytics: the App Store button links to `https://apps.apple.com/app/id6811432467`, untagged by design.
   - After **Accept**: it links to `https://apps.apple.com/app/apple-store/id6811432467?pt=128939460&ct=chatgpt_photofoodlog&mt=8`.
2. The same URL with `utm_campaign=chatgpt_foodlog_x`: untagged after Accept too.
3. In Vercel Web Analytics → Events, after consented visits: `Ad Landing View` with `campaign=chatgpt_photofoodlog`, `tagged=true`. These are tagged visits, not ad clicks; keep Ads Manager's clicks separate.
