import { ConfigError } from './config.ts';
import { userIsSubject } from './experience-policy.ts';

export interface HybridRecallConfig {
  /** Minimum cosine similarity for standalone open semantic recall. */
  openSimilarity?: number;
  /** Minimum cosine similarity for private semantic topicality on a personal user turn. */
  privateSimilarity?: number;
  /** As openSimilarity for a candidate that matched through a cue vector (`via: 'cue'`). Default: openSimilarity. */
  cueOpenSimilarity?: number;
  /** As privateSimilarity for a cue-vector match. Default: privateSimilarity. */
  cuePrivateSimilarity?: number;
  /** Minimum Cross-Encoder probability for open candidates (`via: 'rerank'`). Default 0.55. */
  rerankOpenThreshold?: number;
  /** Minimum Cross-Encoder probability for private candidates (`via: 'rerank'`). Default 0.70. */
  rerankPrivateThreshold?: number;
}

export const HYBRID_RECALL_DEFAULTS: Readonly<{ openSimilarity: number; privateSimilarity: number }> = Object.freeze({
  openSimilarity: 0.53,
  privateSimilarity: 0.52,
});

export const RERANK_DEFAULTS: Readonly<{ rerankOpenThreshold: number; rerankPrivateThreshold: number }> = Object.freeze({
  rerankOpenThreshold: 0.55,
  rerankPrivateThreshold: 0.70,
});

export function resolveHybridRecall(config: HybridRecallConfig): Required<HybridRecallConfig> {
  const openSimilarity = config.openSimilarity ?? HYBRID_RECALL_DEFAULTS.openSimilarity;
  const privateSimilarity = config.privateSimilarity ?? HYBRID_RECALL_DEFAULTS.privateSimilarity;
  const result = {
    openSimilarity, privateSimilarity,
    cueOpenSimilarity: config.cueOpenSimilarity ?? openSimilarity,
    cuePrivateSimilarity: config.cuePrivateSimilarity ?? privateSimilarity,
    rerankOpenThreshold: config.rerankOpenThreshold ?? RERANK_DEFAULTS.rerankOpenThreshold,
    rerankPrivateThreshold: config.rerankPrivateThreshold ?? RERANK_DEFAULTS.rerankPrivateThreshold,
  };
  for (const [key, value] of Object.entries(result)) {
    if (!Number.isFinite(value) || value < 0 || value > 1) throw new ConfigError(`hybrid.${key} must be in [0, 1]`);
  }
  return result;
}

const WITHDRAWS = /算了|当我没问|撤回(?:刚才的)?(?:问题|提问)|(?:不[用必需要]|别)(?:再|回答|答复|答)?.{0,8}(?:回答|答复|答[了这那]|问题|那题|这题)|\b(?:never mind|scratch that|forget I asked|ignore (?:that|my) question|no need to answer)\b/iu;
const DENIES_TOPIC = /(?:并非|不是|没(?:有)?)(?:来|要|在|想|要在)*问|不(?:想|打算|愿意)(?:再)?问|不想知道|\b(?:not asking|not interested in|didn['’]t ask)\b/iu;
const QUOTE = /[“「『"][^”」』"\n]+[”」』"]/gu;
const EDITS_TEXT = /翻译|改写|润色|重写|拼写|标点|语病|遣词|措辞|改成.{0,10}(?:问句|陈述句|疑问句)|\b(?:translate|paraphrase|proofread|punctuate|rephrase)\b/iu;
const RECALL_REQUEST = /还记得|帮我回忆|按我|沿用|照旧|之前.{0,10}(?:说|提|定|约|选|要求)|\b(?:remember|recall|as before|as usual|my usual|previously(?: chose| asked))\b/iu;
const NEW_TOPIC = /(?:[，,。！？!?；;]\s*)(?:但(?:是)?|不过|另外|再问|改问|换个话题|另一个问题|\b(?:but|instead|separately|another question)\b)/iu;
const GENERAL_INFO = /(?:一般|通常|普遍).{0,10}(?:怎样|怎么|如何|有哪)|科普|\b(?:in general|generally|educational|in theory)\b/iu;
const WRITING_SAMPLE = /(?:网页|文案|广告|台词|提示|范例|示例|标语).{0,15}(?:怎样写|怎么写|如何写|怎么说)|\b(?:write|draft) (?:a|an) (?:sample|generic|example)\b/iu;
const THIRD_PERSON = /(?:邻居|同事|朋友|室友|亲戚|别人|他人).{0,6}(?:问|说|想知道)|(?:他|她|他们|她们)(?:的|遇到|去|到|问|想|放|搁|用|有没有|有什么|要|带|在哪|怎么|多久|几|说|因为|每)|\b(?:his|her|their|she|he|them)\b/iu;
const OWN_TOPIC = /(?:^|[\s，,。！？?!；;])我(?:的|自己|在|到|要|用|把|那|这|该|想|还|有|当|每|去)|\b(?:my|mine|myself)\b/iu;

const REL_WORDS_ZH = '同事|朋友|室友|邻居|亲戚|家人|妹妹|姐姐|哥哥|弟弟|爸妈|父母|爸爸|妈妈|爸|妈|孩子|小孩|儿子|女儿|老公|老婆|丈夫|妻子|男朋友|女朋友|老板|领导|客户|同学|老师|别人|他人';
const REL_WORDS_EN = 'colleague|coworker|co-worker|friend|roommate|neighbou?r|sister|brother|mom|mum|mother|dad|father|parents?|wife|husband|partner|boyfriend|girlfriend|son|daughter|kid|child|boss|manager|client|customer|teacher|classmate|someone else|others';
const ON_BEHALF_OF = new RegExp(`(?:^|[\\s，,。！？!?；;])(?:我)?(?:替|帮)(?:我(?:的)?)?(?:${REL_WORDS_ZH}|他|她|他们|她们)(?:问|查|选|买|找|挑|看|写|起草|准备|处理|解决|办)|\\b(?:for|on behalf of)\\s+(?:a\\s+|an\\s+|my\\s+|our\\s+|his\\s+|her\\s+|their\\s+)?(?:${REL_WORDS_EN})\\b`, 'iu');
const EXTERNAL_DRAFT = new RegExp(`(?:写|起草|拟|发|回)(?:一?[封篇份条段个]?)?(?:给|发给|回给|面向|寄给).{0,15}(?:客户|同事|朋友|领导|老板|对方|外人|别人|他人|大家|用户|读者|嘉宾|团队)|(?:给|发给|回给|面向|寄给).{0,15}(?:客户|同事|朋友|领导|老板|对方|外人|别人|他人|大家|用户|读者|嘉宾|团队).{0,15}(?:写|起草|拟|发|回)|(?:帮|替)(?:我(?:的)?)?(?:${REL_WORDS_ZH}|他|她).{0,10}(?:写|起草|拟|改|润色|翻译|发|回)|\\b(?:write|draft|compose|reply|send)\\b.{0,30}\\b(?:to|for)\\s+(?:a\\s+|an\\s+|my\\s+|our\\s+|the\\s+|his\\s+|her\\s+|their\\s+)?(?:${REL_WORDS_EN})\\b|\\b(?:email|letter|message|note|announcement|apology)\\s+(?:to|for)\\s+(?:a\\s+|an\\s+|my\\s+|our\\s+|the\\s+)?(?:${REL_WORDS_EN})\\b`, 'iu');
const RELATION_SUBJECT = new RegExp(`(?:^|[\\s，,。！？!?；;])(?:我(?:的)?)(?:${REL_WORDS_ZH})(?![和跟与])|\\bmy\\s+(?:${REL_WORDS_EN})s?\\b(?!\\s+(?:and|&)\\s+I\\b)`, 'iu');

/** Text outside literal transformations and any expressly abandoned subject. */
export function hybridTopicFrame(query: string): { query: string; personal: boolean; suppressCare: boolean; allowPersonTopic: boolean } {
  const text = query.normalize('NFKC');
  const unquoted = text.replace(QUOTE, ' ');
  const transformsQuote = text !== unquoted && EDITS_TEXT.test(unquoted);
  let active = transformsQuote ? unquoted : text;
  if (WITHDRAWS.test(unquoted) || DENIES_TOPIC.test(unquoted)) {
    const separator = NEW_TOPIC.exec(active);
    const next = separator && active.slice(separator.index + separator[0].length).trim();
    active = next && !WITHDRAWS.test(next) && !DENIES_TOPIC.test(next) ? next : '';
  } else if (transformsQuote && !RECALL_REQUEST.test(unquoted)) {
    const separator = NEW_TOPIC.exec(unquoted);
    active = separator ? unquoted.slice(separator.index + separator[0].length).trim() : '';
  }
  const thirdParty = (THIRD_PERSON.test(active) || RELATION_SUBJECT.test(active)) && !(OWN_TOPIC.test(active) && userIsSubject(active));
  const externalAudience = EXTERNAL_DRAFT.test(active) || ON_BEHALF_OF.test(active);
  const allowPersonTopic = !!active && !externalAudience && !GENERAL_INFO.test(active) && (!WRITING_SAMPLE.test(active) || RECALL_REQUEST.test(active));
  const personal = allowPersonTopic && !thirdParty;
  return {
    query: active,
    personal,
    suppressCare: !personal,
    allowPersonTopic,
  };
}
