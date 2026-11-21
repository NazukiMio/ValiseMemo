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

export function experiencePersonalTask(current: string, prior?: string): { authorized: boolean; topic: string } {
  const text = current.trim();
  const words = text.replace(QUOTED, ' ');
  const isOther = (query: string) => THIRD_PERSON_SUBJECT.test(query) || OTHER.test(query.replace(RECIPIENT, ' '));
  if (!text || isOther(text) || OTHER_TASK.test(words)) return { authorized: false, topic: text };
  if (OWNER.test(words.replace(POLITE, ' '))) return { authorized: true, topic: text };
  const previous = prior?.replace(QUOTED, ' ');
  if (prior && previous && OWNER.test(previous.replace(POLITE, ' ')) && !isOther(prior) && !OTHER_TASK.test(previous) && FOLLOW_UP.test(text)) {
    return { authorized: true, topic: `${text}\n${prior}` };
  }
  const implicitHistory = ((HISTORICAL.test(words) || REMINISCENT.test(words)) && SPECIFIC_QUESTION.test(words)) || CONCRETE_HISTORY.test(words);
  return { authorized: implicitHistory, topic: text };
}
