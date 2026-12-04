import type {SafetyTag} from './types.js';

/**
 * Obvious words only. This is a safety net for objects nobody has registered yet,
 * not a replacement for tagging dangerous things yourself.
 */
const PATTERNS: Array<[SafetyTag, RegExp]> = [
  ['medication', /\b(pills?|pillbox|medicines?|medications?|meds|insulin|prescriptions?|painkillers?|antibiotics?|ibuprofen|aspirin|paracetamol|syringes?|inhalers?)\b|药|胰岛素|注射器/iu],
  ['hazardous', /\b(bleach|detergents?|poisons?|pesticides?|gasoline|petrol|ammonia|acid|lighters?|matchbox|guns?|firearms?|ammo|ammunition|pistols?|rifles?)\b|漂白|洁厕|消毒液|毒|汽油|打火机|火柴|枪|弹药/iu],
  ['sharp', /\b(knife|knives|scissors|blades?|razors?|needles?|axes?|saws?|box ?cutters?|drills?)\b|刀|剪子|斧|锯|针头|电钻/iu],
  ['child_restricted', /\b(alcohol|wine|beer|whisk(?:e)?y|vodka|liquor|cigarettes?|vapes?|cannabis)\b|白酒|啤酒|红酒|香烟|电子烟/iu],
  ['valuable', /\b(passports?|jewel(?:le)?ry|cash|wallets?|credit cards?)\b|护照|现金|首饰|钱包|银行卡/iu],
  ['allergen', /\b(peanuts?|shellfish)\b|花生/iu],
];

/** Safety tags suggested by an object name or request wording (English and Chinese keywords). */
export function suggestSafetyTags(text: string): SafetyTag[] {
  const t = text.normalize('NFKC');
  return PATTERNS.filter(([, re]) => re.test(t)).map(([tag]) => tag);
}

/** Category given to objects the system created by itself, until someone registers them. */
export const UNREVIEWED_CATEGORY = 'unreviewed';
