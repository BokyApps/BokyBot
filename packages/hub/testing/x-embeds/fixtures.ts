/**
 * OB-80: a hand-written syndication answer, shaped like the ones Vercel's `react-tweet`
 * reads (MIT; `api/types/tweet.ts`). No test makes a live call, so the shape is pinned here
 * and the parser is tested against it.
 */
export const syndicationFixture = {
  __typename: "Tweet",
  id_str: "1791000000000000000",
  lang: "en",
  created_at: "2026-11-13T10:00:00.000Z",
  text: "Ship it.\n\nDocs: https://example.com/docs @teammate #launch",
  user: {
    id_str: "42",
    name: "Sarel",
    screen_name: "sarel",
    verified: true,
    is_blue_verified: true,
    profile_image_url_https:
      "https://pbs.twimg.com/profile_images/1/avatar_normal.jpg",
  },
  mediaDetails: [
    {
      type: "photo",
      media_url_https: "https://pbs.twimg.com/media/photo-one.jpg",
      original_info: { width: 1200, height: 800 },
    },
    {
      type: "video",
      media_url_https: "https://pbs.twimg.com/media/poster-two.jpg",
      original_info: { width: 1280, height: 720 },
    },
  ],
  quoted_tweet: {
    __typename: "Tweet",
    id_str: "1780000000000000000",
    created_at: "2026-11-12T09:00:00.000Z",
    text: "The original post",
    user: {
      id_str: "7",
      name: "Teammate",
      screen_name: "teammate",
      verified: false,
      is_blue_verified: false,
      profile_image_url_https:
        "https://pbs.twimg.com/profile_images/2/other_normal.png",
    },
    mediaDetails: [],
  },
  favorite_count: 1234,
  conversation_count: 56,
  retweet_count: 78,
} as const;

/** A 1×1 transparent PNG, the first bytes `attachmentMediaType` sniffs as `image/png`. */
export const PNG_BYTES = Uint8Array.from(
  Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489",
    "hex",
  ),
);
