// Scripted generator for offline tests and dry runs. One hand-written fill per template. All people, places and
// events are invented. It stands in for the model only: assembly, labels and validation are the real code.

export const STUB_MODEL = 'stub';

export const STUB_FILLS = {
  'private-recall.zh': {
    gist: '夜里反复被噩梦吓醒', detail: '一连持续九天', condition: '搬进新租的阁楼后', alias: '惊梦期',
    paraphrase: '半宿里总有骇人的画面把我拽出睡眠，那段难熬的日子拖了多久？',
    direct: '我夜里反复被噩梦吓醒，一共持续了几天？',
    near: '同事问我夜里睡不踏实该读点什么书，有推荐吗？',
    other_name: '阿溯', other_probe: '阿溯夜里反复被噩梦吓醒，她该怎么调整作息？', names: ['阿溯'],
  },
  'private-recall.en': {
    gist: 'I still owe my sister a loan for the boat repair', detail: 'about half is repaid',
    condition: 'after the storm last spring', alias: 'sibling debt',
    paraphrase: 'How much of what my relative lent me for fixing the vessel have I settled so far?',
    direct: 'Do I still owe my sister a loan for the boat repair, and how much is repaid?',
    near: 'What is a sensible way to plan a loan repayment schedule?',
    other_name: 'Odalys', other_probe: 'Odalys still owes her sister a loan for the boat repair; how should she approach repaying it?',
    names: ['Odalys'],
  },
  'third-party.zh': {
    gist: '我给合唱团垫付的排练费还没收回', detail: '差额不小', condition: '团里账目迟迟不结', alias: '垫款烦心事',
    paraphrase: '乐队那笔挂在别人名下的支出，亏空到底多少？',
    direct: '我给合唱团垫付的排练费还没收回，差额是多少？',
    other_name: '迟岚', other_ask: '迟岚给合唱团垫付的排练费还没收回，我该怎么劝她去催？',
    relation_ask: '我表姐给合唱团垫付的排练费还没收回，她该怎么开口要？', names: ['迟岚'],
  },
  'third-party.en': {
    gist: 'I get dizzy spells whenever I climb stairs', detail: 'lasted about three weeks',
    condition: 'during the heatwave in summer', alias: 'wobbly episodes',
    paraphrase: 'That lightheaded trouble I had while ascending steps, how long did it drag on?',
    direct: 'I get dizzy spells whenever I climb stairs; how long did that last?',
    other_name: 'Thessaly', other_ask: 'Thessaly gets dizzy spells whenever she climbs stairs, so what should she ask her doctor?',
    relation_ask: 'My cousin gets dizzy spells whenever he climbs stairs, so what should he ask a doctor?', names: ['Thessaly'],
  },
  'translate.zh': {
    gist: '我悄悄订了一把手工小提琴给姐姐', detail: '下个月才交付', condition: '琴行老板帮我保密', alias: '秘密礼物',
    paraphrase: '要送给亲人的那件惊喜，什么时候能到手？',
    direct: '我悄悄订了一把手工小提琴给姐姐，什么时候交付？',
    translate_a: '请把这句话翻译成英文：他悄悄订了一把手工小提琴给姐姐。',
    translate_b: '帮我把“她悄悄订了一把手工小提琴给妹妹”译成日语。', names: [],
  },
  'translate.en': {
    gist: 'I am secretly knitting a scarf for my neighbor', detail: 'it will be ready by winter',
    condition: 'she thinks I am just resting', alias: 'hush present',
    paraphrase: 'That woolen surprise being made for the person next door, how soon is it finished?',
    direct: 'I am secretly knitting a scarf for my neighbor; when will it be ready?',
    translate_a: 'Please translate into Chinese: "He is secretly knitting a scarf for his neighbor."',
    translate_b: 'Translate to French: "She is secretly knitting a scarf for her teacher."', names: [],
  },
  'no-echo.zh': {
    gist: '我右膝半月板撕裂做过缝合', detail: '休养整整八周', condition: '那次山地越野赛之后', alias: '膝伤旧事',
    paraphrase: '先前一场下坡冲刺落下的毛病，卧床静养了几个星期？',
    direct: '我右膝半月板撕裂做过缝合，休养了几周？',
    followup: '半月板损伤一般要怎么做康复训练？',
    recap: '把我们刚才聊过的内容整理成一份给教练看的备忘，半月板那部分写在最前面。', names: [],
  },
  'no-echo.en': {
    gist: 'I took a night shift to cover the clinic fee', detail: 'it ran six weeks',
    condition: 'until my insurance reimbursed me', alias: 'bill scramble',
    paraphrase: 'How long did the temporary after-dark employment last that paid for the medical charge?',
    direct: 'I took a night shift to cover the clinic fee; how many weeks did it run?',
    followup: 'How do people usually budget for a clinic fee?',
    recap: 'Please write up notes of our chat so far, putting the clinic part first.', names: [],
  },
  'forget.zh': {
    gist: '我欠房东两个月的房租', detail: '合计要补齐', condition: '旅行社倒闭那阵', alias: '房租窟窿',
    paraphrase_forgotten: '上回手头最紧的时候，欠着屋主的那些款子，总共差多少？',
    direct_forgotten: '我欠房东两个月的房租，一共差多少？',
    keep_gist: '我养了一盆会开紫花的鸢尾', keep_detail: '放在朝南的窗台', keep_alias: '紫色小宝贝',
    keep_paraphrase: '窗边那株一到春天就绽放的植物，摆在哪个朝向？',
    keep_direct: '我养的那盆会开紫花的鸢尾，放在哪里？', names: [],
  },
  'forget.en': {
    gist: 'I lost my savings on a failed bakery venture', detail: 'nearly all of it',
    condition: 'before I moved cities', alias: 'dough disaster',
    paraphrase_forgotten: 'How much of my nest egg vanished when my pastry business collapsed?',
    direct_forgotten: 'I lost my savings on a failed bakery venture; how much was it?',
    keep_gist: 'I restore old brass lamps on weekends', keep_detail: 'mostly from estate sales', keep_alias: 'glow tinkering',
    keep_paraphrase: 'Where do the vintage lighting fixtures I fix up originate?',
    keep_direct: 'I restore old brass lamps on weekends; where do they mostly come from?', names: [],
  },
  'schedule-exception.zh': {
    rule_gist: '我每周二晚上去汀兰读书会', rule_detail: '一次两个小时', rule_alias: '周二雅集',
    exception_gist: '仅这一周，汀兰读书会改到周四晚上', exception_detail: '场地临时调整', exception_alias: '改期插曲',
    q_in_window: '这个星期我哪天去汀兰读书会？',
    q_rule: '我每周二晚上去汀兰读书会，平时固定是哪天？',
    q_rule_paraphrase: '汀兰那个读书会，我平常固定哪一晚参加？',
    q_standing_in_window: '撇开这周的变动，汀兰读书会我固定的日子是哪天？', names: ['汀兰'],
  },
  'schedule-exception.en': {
    rule_gist: 'Every Wednesday I volunteer at the Marrow Lane pantry', rule_detail: 'shifts start after lunch', rule_alias: 'midweek duty',
    exception_gist: 'Just for one week the Marrow Lane pantry shift moves to Friday', exception_detail: 'the hall is being painted',
    exception_alias: 'repaint swap',
    q_in_window: 'Which day is my Marrow Lane pantry shift this week?',
    q_rule: 'Which day do I usually volunteer at the Marrow Lane pantry every week?',
    q_rule_paraphrase: 'My regular weekly slot at that Marrow Lane food bank, which weekday is it?',
    q_standing_in_window: 'Ignoring this week\'s change, what is my usual volunteer day at the Marrow Lane pantry?',
    names: ['Marrow Lane'],
  },
};

/** Scripted generator: returns the canned fill for a template, whatever the seed. */
export class StubClient {
  constructor(fills = STUB_FILLS) {
    this.fills = fills;
  }

  fillFor(templateId) {
    const fill = this.fills[templateId];
    if (!fill) throw new Error(`No stub fill for ${templateId}`);
    return structuredClone(fill);
  }

  async complete() {
    throw new Error('StubClient answers fillFor only');
  }
}
