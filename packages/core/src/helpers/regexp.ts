export const Expressions = {
  get url() {
    return /(?:https?|wss?|ircs?|s?ftp):\/\/((?:(?:\d{1,3}\.){3}\d{1,3}|localhost|[a-zA-Z0-9\.\-]+\.[a-zA-Z]+)(?::\d+)?)([\/\?#][\p{L}\p{N}\p{M}&\.-\/\?=#\-@%\+_,:!~*]*)?/gu;
  },
  get link() {
    return /https?:\/\/((?:(?:\d{1,3}\.){3}\d{1,3}|localhost|[a-zA-Z0-9\.\-]+\.[a-zA-Z]+)(?::\d+)?)([\/\?#][\p{L}\p{N}\p{M}&\.-\/\?=#\-@%\+_,:!~*]*)?/gu;
  },
  get cashu() {
    return /(?:cashu:\/{0,2})?(cashu(?:A|B)[A-Za-z0-9_-]{100,}={0,3})/gi;
  },
  get nostrLink() {
    return /(?:nostr:)?((npub|note|nprofile|nevent|naddr)1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{58,})/gi;
  },
  get emoji() {
    return /:([a-zA-Z0-9_-]+):/gi;
  },
  get hashtag() {
    // NOTE: cant use \b here because it uses \w which only matches latin letters
    // Skip URL fragments and Markdown anchor destinations. CJK punctuation and emoji can delimit words without spaces.
    return /(?<=^|[^\p{L}#\/])#(?<!:\/\/\S*#|\]\(#)([\p{L}\p{N}\p{M}]+)(?=[\p{Pe}\p{Pi}\p{Pf}.,!?;:'"*…]*(?:\s|$|[。、，！？：；\p{Extended_Pictographic}\p{Regional_Indicator}]))/gu;
  },
  get lightning() {
    return /(?:lightning:)?(LNBC[A-Za-z0-9]+)/gim;
  },
  get blossom() {
    return /blossom:([0-9a-f]{64})\.([a-zA-Z0-9]+)(\?[^\s]*)?/g;
  },
};

/** A list of Regular Expressions that match tokens surrounded by whitespace to avoid matching in URLs */
export const Tokens = {
  get url() {
    return Expressions.url;
  },
  get link() {
    return Expressions.link;
  },
  get cashu() {
    return new RegExp(`(?<=^|\\s|\\s\\()${Expressions.cashu.source}`, "gi");
  },
  get nostrLink() {
    return new RegExp(`(?<=^|\\s|\\s\\()${Expressions.nostrLink.source}`, "gi");
  },
  get emoji() {
    return Expressions.emoji;
  },
  get hashtag() {
    return Expressions.hashtag;
  },
  get lightning() {
    return new RegExp(`(?<=^|\\s|\\s\\()${Expressions.lightning.source}`, "gim");
  },
  get blossom() {
    return new RegExp(`(?<=^|\\s|\\s\\()${Expressions.blossom.source}`, "g");
  },
};
