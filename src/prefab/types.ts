/**
 * prefab/types.ts — is the thing a field points at of the type the field was declared with?
 *
 * Unity drops a reference of the wrong type without a word: a `Button` field pointed at the Image on the
 * same object loads as null, and the button does nothing. In the file both are `MonoBehaviour`. That is
 * how a hand-written popup went out with an X that could not close it, after being read back twice.
 *
 * ONLY WHAT IS CERTAIN IS SAID. A project's own class may derive from anything, so a mismatch is reported
 * only when both sides are Unity's own types, listed here.
 */

/** Unity's UI scripts by guid: fixed in the package, which is on disk only where an editor unpacked it. */
export const UI_SCRIPTS: Record<string, string> = {
  fe87c0e1cc204ed48ad3b37840f39efc: 'Image',
  '1344c3c82d62a2a41a3576d8abb8e3ea': 'RawImage',
  '4e29b1a8efbd4b44bb3f3716e73f07ff': 'Button',
  '9085046f02f69544eb97fd06b6048fe2': 'Toggle',
  '67db9e8f0e2ae9c40bc1e2b64352a6b4': 'Slider',
  '2a4db7a114972834c8e4117be1d82ba3': 'Scrollbar',
  '1aa08ab6e0800fa44ae55d278d1423e3': 'ScrollRect',
  '31a19414c41e5ae4aae2af33fee712f6': 'Mask',
  '3312d7739989d2b4e91e6319e9a96d76': 'RectMask2D',
  dc42784cf147c0c48a680349fa168899: 'GraphicRaycaster',
  '3245ec927659c4140ac4f8d17403cc18': 'ContentSizeFitter',
  '86710e43de46f6f4bac7c8e50813a599': 'AspectRatioFitter',
  '306cc8c2b49d7114eaa3623786fc2126': 'LayoutElement',
  '30649d3a9faa99c48a7b1166b86bf2a0': 'HorizontalLayoutGroup',
  '59f8146938fff824cb5fd77236b75775': 'VerticalLayoutGroup',
  '8a8695521f0d02e499659fee002a26c2': 'GridLayoutGroup',
  f4688fdb7df04437aeb418b961361dc5: 'TextMeshProUGUI',
  '2da0c512f12947e489f739169773d7ca': 'TMP_InputField',
};

/** What each type is besides itself. `Component` and `Object` fit everything on a GameObject. */
const BASES: Record<string, string[]> = {
  Image: ['MaskableGraphic', 'Graphic'], RawImage: ['MaskableGraphic', 'Graphic'],
  TextMeshProUGUI: ['TMP_Text', 'MaskableGraphic', 'Graphic'],
  Button: ['Selectable'], Toggle: ['Selectable'], Slider: ['Selectable'], Scrollbar: ['Selectable'], TMP_InputField: ['Selectable'],
  HorizontalLayoutGroup: ['HorizontalOrVerticalLayoutGroup', 'LayoutGroup'], VerticalLayoutGroup: ['HorizontalOrVerticalLayoutGroup', 'LayoutGroup'],
  GridLayoutGroup: ['LayoutGroup'], GraphicRaycaster: ['BaseRaycaster'],
  ScrollRect: [], Mask: [], RectMask2D: [], ContentSizeFitter: [], AspectRatioFitter: [], LayoutElement: [],
  GameObject: [], Transform: [], RectTransform: ['Transform'], CanvasGroup: [], Canvas: [], CanvasRenderer: [], Animator: [],
};
const DECLARABLE = new Set([...Object.keys(BASES), ...Object.values(BASES).flat()]);

/** `Button _close;` → `Button`, for one serialized field of a C# script. */
export function declaredType(source: string, field: string): string | undefined {
  const name = field.replace(/[^\w]/g, '');
  const m = new RegExp(`(?:^|[\\s\\]])([A-Za-z_][\\w.]*)\\s+${name}\\s*(?:;|=|,)`, 'm').exec(source);
  return m?.[1].split('.').pop();
}

/** The mismatch in words, or undefined when it fits or cannot be known. */
export function wrongType(declared: string | undefined, actual: string): string | undefined {
  if (!declared || !DECLARABLE.has(declared) || !(actual in BASES)) return undefined;
  if (declared === actual || BASES[actual].includes(declared)) return undefined;
  return `WRONG TYPE: the script declares ${declared}, so Unity loads null here`;
}
