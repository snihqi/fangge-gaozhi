/**
 * 标点处理规则（与字体无关）
 *
 * - 句读 `。，、；：？！`：竖排时改为水平排布，运行时用 Canvas 实测墨迹后对到格心
 * - 破折号 `—`：竖排时旋转 90°（三款正文字体都没有竖排形态）
 * - 省略号 `…`：使用字体自带的竖排字形，不做处理
 *
 * 注：三款正文字体的标点都画在常规左下位置（Canvas 实测墨迹中心 x≈18–21），
 * 因此不再需要「借霞鹜字形」这套回退机制。
 */



/**
 * 破折号：三款正文体的竖排 `—` 都是横线，需旋转 90° 成竖线。
 * （若将来引入"竖排自带竖线破折号"的字体，需在此加一个按字体判断的分支。）
 */
export function needsDashRotate(char: string): boolean {
  return char === '—' || char === '―' || char === '─';
}

/** 竖排时需要做「墨迹居中」的标点（运行时用 Canvas 实测后对到格心） */
const INK_CENTER_CHARS = new Set(['。', '，', '、', '；', '：', '？', '！']);

export function needsInkCenter(char: string): boolean {
  return INK_CENTER_CHARS.has(char);
}
