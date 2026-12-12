/** A status alone should never hide a more informative result. */
export function isDeliveryStatusOnly(text) {
  return /^(?:(?:任务)?(?:已|已经)?(?:全部)?(?:完成|交付|处理完毕|搞定)|done|completed)[。！!.]*$/i.test(text.trim());
}
