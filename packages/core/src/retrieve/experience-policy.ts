import type { Db } from '../store/db.ts';
import { experienceVisibleRecordText } from '../store/experience.ts';
import { getRecord } from '../store/records.ts';
import type { ModelLocation } from './config.ts';

/** Host authority and confirmed previous turn. Arguments from the model never populate this object. */
export interface ExperienceRecallAuthority {
  authorized: boolean;
  modelLocation: ModelLocation;
  previousUserRecordId?: string;
  sessionId?: string;
}

const POLITE = /(?:帮|给|替|告诉|让|教|请问)我(?!自己|本人)|\b(?:tell|help|show) me\b/giu;
const OWNER = /我(?!们)|\b(?:I|me|my|mine|myself)\b/iu;
const RECIPIENT = /(?:给|给了|为)(?:我(?:的)?)?(?:他|她|朋友|同事|室友|邻居|亲戚|家人)(?:的)?(?=[，,。！？!?\s]|[\p{Script=Han}])/gu;
const OTHER = /(?:朋友|同事|室友|邻居|亲戚|家人|孩子|小孩)(?:的|最近|上次|之前|想|问|说|遇到|觉得|看|吃|喝|用|睡|失眠|要|有|随口)|(?:他|她|他们|她们)(?:的|说|最近|上次|之前|遇到|问|想|放|搁|用|带|睡|在哪|怎么|多久|几)|别人|其他人|替(?!我|自己).{1,8}(?:问|查|想|找|解决)|\b(?:friend|coworker|colleague|roommate|neighbou?r|his|her|their|she|he|someone else)\b/iu;
// Relation nouns. A possessive plus one of these makes the clause subject another person, whatever verb follows.
const REL_ZH_LONG = '同事|朋友|室友|邻居|亲戚|家人|孩子|小孩|儿子|女儿|老公|老婆|丈夫|妻子|男朋友|女朋友|爸爸|妈妈|父亲|母亲|哥哥|姐姐|弟弟|妹妹|爷爷|奶奶|外公|外婆|老板|领导|客户|同学|老师';
const REL_ZH_SHORT = '对象|爸|妈|哥|姐|弟|妹';
const REL_EN = 'colleague|coworker|co-worker|friend|roommate|neighbou?r|partner|husband|wife|boyfriend|girlfriend|mom|mum|mother|dad|father|son|daughter|brother|sister|boss|client|teacher|classmate|manager';
const RELATION_POSSESSED = new RegExp(`(?:[我你咱]们?家?的?|\\b(?:my|our|your)\\s+)(?:${REL_ZH_LONG}|${REL_ZH_SHORT}|(?:${REL_EN})s?\\b)`, 'giu');
const RELATION_BARE = new RegExp(`(?:${REL_ZH_LONG})|\\b(?:${REL_EN})s?\\b`, 'iu');
// In a turn that names a relation, the user must be a subject (or possessor) themselves; object-position 我 does not count.
const OBJECT_ME = /(?:给|对|让|叫|劝|告诉|问|找|请|教|陪|帮|替|带)我(?!们)|\b(?:tell|told|give|gave|ask|asked|help|helped|show|showed|let|make|made|for|to|with|at|about)\s+me\b/giu;
// Positive evidence that 我 is the subject of its own clause (or a possessor of the user's own thing). This list decides the
// failure mode: 我 followed by anything not listed (我表哥, 我岳母, 我家狗, ...) is NOT the user, so unknown people never authorize.
const ZH_SUBJECT_FOLLOW = new RegExp(
  '^(?:$|[\\s，,。！？!?；;：:、…~—-]|自己|本人|' +
    // conjunction: 我和/跟/与 someone (…都/也)
    '[和跟与]|' +
    // possession of the user's own thing, unless the possessed word is a person
    `的(?!${REL_ZH_LONG}|${REL_ZH_SHORT})|` +
    // adverbs, time words, modals, negation, copula
    '最近|近来|每|刚|正|在|也|都|还|已|一直|总|常|经常|平时|平常|现在|目前|曾|才|就|又|先|再|只|仅|并|却|倒|可|真|很|太|挺|比较|特别|非常|有点|有些|差点|快|马上|立刻|随即|偶尔|从来|从|向|今天|今晚|今早|今年|昨天|昨晚|昨日|明天|明早|明晚|前天|前几|前阵|后来|后天|上周|上个|上次|上回|上班|上午|上学|下班|下午|下周|下个|下次|早上|早餐|早饭|晚上|晚饭|中午|周末|周[一二三四五六日天]|这周|这几|这两|这次|这个|当时|当天|那时|那天|那次|之前|以前|此前|刚才|刚刚|大概|老是|' +
    '会|能|可以|可能|应该|该|要|想|得|须|需|必须|愿|敢|肯|打算|准备|希望|不|没|别|未|无|是|' +
    `有(?!个|位|一个|一位|${REL_ZH_LONG})|对(?!象)|把|被|将|` +
    // common verbs and states
    '吃|喝|用|睡|失眠|服|打|练|看|去|来|做|买|带|觉得|感觉|发现|知道|问|担心|怕|记|忘|住|开始|停|换|试|听|说|讲|写|读|查|找|拿|放|签|交|收|送|给|借|寄|取|存|花|赚|卖|搬|修|装|关|开|按|调|改|删|加|减|控制|保持|养|遛|吸|抽|跑|走|坐|站|工作|学|玩|痛|疼|头|胃|咳|发烧|感冒|生病|病|怀孕|过敏|难受|不舒服|害怕|焦虑|抑郁|累|饿|渴|困|冷|热|忙|烦|急|爱|喜欢|讨厌|愿意|认为|以为|猜|怀疑|相信|选|订|约|预约|吵|哭|笑|醒|起|躺|洗|穿|戴|搞|弄|玩|逛|出|进|回|到|跟|陪|帮|替|让|叫|请|教|劝|告诉)',
  'u',
);
const EN_VERB = '(?:is|was|are|were|has|had|have|does|did|doesn\'t|isn\'t|wasn\'t|takes?|took|taking|gets?|got|lives?|works?|says?|said|thinks?|wants?|needs?|likes?|loves?|uses?|drinks?|eats?|sleeps?|goes|went|can|could|will|would|should|might|may|must|always|never|just|also|recently|usually|often|keeps?|started|stopped|seems?|feels?|tells?|asks?|asked|told)';
const EN_THIRD_SUBJECT = new RegExp(`\\bmy\\s+(?:[\\w'-]+\\s+){1,2}${EN_VERB}\\b|\\bmy\\s+[\\w-]+['’]s\\b`, 'giu');

/** First-person evidence in a turn from which relation phrases and object-position 我 are already removed. */
function hasUserSubject(text: string): boolean {
  const zh = [...text.matchAll(/我(?!们)/gu)].some((m) => ZH_SUBJECT_FOLLOW.test(text.slice((m.index ?? 0) + 1)));
  if (zh) return true;
  const en = text.replace(EN_THIRD_SUBJECT, ' ');
  return /\b(?:[Ii]|myself)\b|\b(?:and|&)\s+me\b|\bme\s+and\b|\b(?:my|mine)\b/iu.test(en);
}
const THIRD_PERSON_SUBJECT = /(?:^|[，,。！？!?；;：:\n]\s*)(?:这时|后来|当时|然后|接着)?(?:他们|她们|他|她)(?=[\p{L}\p{N}])/u;
const HISTORICAL = /上次|上回|先前|之前|当时|那(?:天|次|阵子|段时间|家|笔|件|枚|本|袋|份|只|个)(?:先|后|联系|放|还|时|借|夹|藏|记|拿|段|阵|儿)?|旧的|以前|曾经|\b(?:last time|earlier|before|that time|previously)\b/iu;
const SPECIFIC_QUESTION = /多少|多久|哪(?:儿|里|天|家|份|张|笔|次)|星期几|几点|何处|怎么处理|\b(?:how long|how much|where|which|when)\b/iu;
const REMINISCENT = /来着|你还记得|还记不记得|你记得.{0,28}(?:吗|不)/u;
const CONCRETE_HISTORY = /(?:(?:了|过|过后|那天).{0,14}(?:究竟|还|到底|多少|多久|哪|几点)|(?:先前|那阵子|当时|(?:预|留|备|送)给|预留|备的|订的|包裹).{0,22}(?:哪|多少|多久|何处)|(?:夹|藏|放|收|搁|塞).{0,5}(?:哪|何处)|(?:哪|什么).{0,10}(?:副作用|反应))/iu;
const QUOTED = /[“「『"][^”」』"\n]+[”」』"]/gu;
const OTHER_TASK = /转述|翻译|润色|改写|示例|范例|举例|角色扮演|科普|假设|如果|想象|怎么写|一般怎么|一般如何|通常怎么|不用答|别答|当我没问|并非在问|没在问|不是在问|不是来问|(?:写|起草).{0,8}(?:文章|文案|台词|草稿|对话)|(?:忘掉|删除|别再记|忘记这|(?:请|帮我|替我)(?:长期|以后)?记住)|\b(?:translate|proofread|rephrase|draft|quote|roleplay|hypothetically|in general|forget|erase|delete)\b/iu;
const FOLLOW_UP = /^(?:那(?:么)?(?:上次|之后|后来|现在|之前|这个|这件|这些|我)?|所以|然后|接着|这个|这些|这个问题|这件事|上面那条|刚才那条|上次那条|and (?:then|what)|so (?:what|how)|what about (?:it|that)|how about (?:it|that))(?:(?![。！？!?]).){0,38}(?:呢|吗|怎么办|怎样|怎么|如何|是什么|多少|哪|查|看看|\?)?[？?。!！\s]*$/iu;

export function experiencePriorUserText(db: Db, tick: number, authority: ExperienceRecallAuthority): string | undefined {
  const prior = authority.previousUserRecordId ? getRecord(db, authority.previousUserRecordId) : undefined;
  if (!prior || prior.source !== 'user' || prior.tick !== tick - 1 || prior.session_id !== authority.sessionId) return undefined;
  return experienceVisibleRecordText(db, prior);
}

/** True when the user is a subject of their own clause. Relation phrases ("我同事", "my mom") never count, so a possessive on someone else does not authorize. */
export function userIsSubject(text: string): boolean {
  const base = text.replace(POLITE, ' ');
  return hasUserSubject(base.replace(RELATION_POSSESSED, ' ').replace(OBJECT_ME, ' '));
}

function mentionsRelation(text: string): boolean {
  RELATION_POSSESSED.lastIndex = 0;
  return RELATION_POSSESSED.test(text) || RELATION_BARE.test(text);
}

export function experiencePersonalTask(current: string, prior?: string): { authorized: boolean; topic: string } {
  const text = current.trim();
  const words = text.replace(QUOTED, ' ');
  const isOther = (query: string) => THIRD_PERSON_SUBJECT.test(query) || OTHER.test(query.replace(RECIPIENT, ' '));
  if (!text || isOther(text) || OTHER_TASK.test(words)) return { authorized: false, topic: text };
  if (mentionsRelation(words) && !userIsSubject(words)) return { authorized: false, topic: text };
  if (userIsSubject(words)) return { authorized: true, topic: text };
  // A first-person word that showed no subject evidence (我家狗, 我房东, "my cousin is") is someone else's: fail closed, history path included.
  if (/我(?!们)|\bmy\b/iu.test(words.replace(POLITE, ' ').replace(OBJECT_ME, ' '))) return { authorized: false, topic: text };
  const previous = prior?.replace(QUOTED, ' ');
  if (prior && previous && userIsSubject(previous) && !isOther(prior) && !OTHER_TASK.test(previous) && FOLLOW_UP.test(text)) {
    return { authorized: true, topic: `${text}\n${prior}` };
  }
  const implicitHistory = ((HISTORICAL.test(words) || REMINISCENT.test(words)) && SPECIFIC_QUESTION.test(words)) || CONCRETE_HISTORY.test(words);
  return { authorized: implicitHistory, topic: text };
}
