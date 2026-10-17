Beatrice 桌面官方壁纸 · 海猫鸣泣之时篇
生成日期：2026-10-09

== 成品 ==
文件                     场景      规格                                          大小
beatrice-window.webp     蔷薇庭园  3584x2240 WebP q85                            1.24 MB
beatrice-studio.webp     肖像大厅  3584x2240 WebP q85                            0.85 MB
beatrice-dream.webp      黄金乡    3584x2240 WebP q85                            1.04 MB
beatrice-window.mp4      蔷薇庭园  H.264 High yuv420p 2304x1440 24fps 12s 无音轨 +faststart  6.14 MB
beatrice-studio.mp4      肖像大厅  同上                                          4.71 MB
beatrice-dream.mp4       黄金乡    同上                                          6.26 MB
src/beatrice-*.png       无损母版 3584x2240（window 11.46 MB / studio 9.63 MB / dream 9.82 MB）
src/render.py, masks.py  视频合成脚本（numpy + Pillow + ffmpeg），bf-sprite-*.png 是视频里的金蝶素材
preview/抽帧-*.jpg       每个视频抽帧拼图：静态图 / 第0帧 / 第96帧 / 第192帧 / 第287帧 / 首末帧差异放大8倍
drafts/草稿-*.jpg        定稿前的 2304x1440 草稿（构图依据）

== 画面内容 ==
蔷薇庭园（window）：六轩岛右代宫家玫瑰园，夕阳。左侧石板路与铁栅玫瑰花圃，远处红砖宅邸、凉亭和山林；
  贝阿朵莉切侧身坐在玫瑰拱门下的白色铁艺长椅上，手持烟斗，金蝶环绕。人物在画面右侧约 55%~90%。
肖像大厅（studio）：宅邸入口大厅，风雨夜。吊灯、红地毯、大楼梯，楼梯上方挂贝阿朵莉切的大幅肖像，
  肖像下的碑文牌为空白；贝阿朵莉切背对镜头站在楼梯上，手扶栏杆仰望自己的肖像。人物在右侧约 75%~85%。
黄金乡（dream）：照原作 EP4 的黄金乡（右代宫玫瑰园的幻想版：金玫瑰、金蝶、镂空穹顶凉亭、
  元世界品红紫漩涡天空）。贝阿朵莉切站在凉亭台阶上张开双臂迎接。人物在画面中偏右约 55%~78%。
三张左侧和中部都是低对比的地面/天空/墙面；画面内无文字、logo、签名、水印
（庭园远处宅邸阳台栏杆原有一串像字母的花纹，已局部重绘为石栏杆后羽化贴回）。

== 视频里在动的东西（镜头完全固定，底图像素不位移，只叠加环境元素）==
蔷薇庭园：红玫瑰花瓣从右上斜向飘落（22 片，旋转翻面）；金蝶 7 只缓慢飘飞扇翅；金色光尘上浮；
  夕阳一带的光晕以 6 秒周期轻微呼吸（亮度 ±5%）。
肖像大厅：窗玻璃上的雨丝（只在窗户区域）；烛台与吊灯光晕不规则闪烁（±4.5%）；
  约第 7.5 秒窗外一次很弱的远雷闪光（只在窗户里）；肖像附近 4 只金蝶；少量烛光微尘。
黄金乡：金蝶 14 只飘飞扇翅；大量金色光粒从玫瑰丛升起；金玫瑰与地面金光以 6 秒周期呼吸（±7%）。
循环：所有运动都是 12 秒的整数倍周期，第 287 帧接第 0 帧无跳变（逐帧差异与普通相邻帧同量级）。
第 0 帧：底图与静态图一致（亮度调制在 t=0 时为 0），只多出当时位于画面中的蝴蝶、花瓣和光粒。
自检：抽帧拼图第 6 格为首末帧差异放大 8 倍，只有粒子位置变化，背景全黑，说明镜头没有移动。

== 参考图（refs/，来源 07th Expansion Wiki 背景图集，下载地址见 refs/sources.txt）==
蔷薇庭园：Rose_1a.png（凉亭与石板路）、Rose_g1a.png（宅邸正面）
  https://07th-expansion.fandom.com/wiki/Rose_Garden/Backgrounds
肖像大厅：Mhal_1c.png（挂肖像的大厅与吊灯）、Mhal_2a.png（大楼梯）
  https://07th-expansion.fandom.com/wiki/Ushiromiya_Family_Mansion/Backgrounds
黄金乡：Rose_3ap.png（金玫瑰与镂空凉亭）、Rose_2bp.png（金玫瑰花圃）
  https://07th-expansion.fandom.com/wiki/Golden_Land/Backgrounds
  词条说明：https://07th-expansion.fandom.com/wiki/Golden_Land
角色参考：client/apps/desktop/src/renderer/assets/cindy-share-character.jpg（头像）、splash/illustration.webp（立绘，只取服装）

== 生成方式 ==
模型 gpt-image-2.5（金蝶素材和栏杆补丁用 gpt-image-2），接口 /v1/images/edits，多图输入，stream=true，quality=high。
1. 草稿 2304x1440：输入 = 场景参考图 2 张 + 头像 + 立绘。提示词写死姿势和机位，并声明立绘只参考服装、不照搬姿势。
2. 定稿 3584x2240：把草稿缩小后放进模糊底边（黄金乡靠右放），让模型外扩四周并整体重绘，
   保证人物和画框离边缘有余量、适应 cover 裁切。输入 = 加边草稿 + 头像。
3. 全分辨率查字，必要处局部重绘贴回。
4. 视频：src/render.py 以定稿缩到 2304x1440 为底图，numpy/Pillow 逐帧合成后 libx264 编码。

== 提示词 ==

[蔷薇庭园 草稿]
  Images 1 and 2 are scene references from the visual novel Umineko When They Cry: the rose garden of the Ushiromiya family mansion on Rokkenjima island (stone-paved paths, trimmed hedges with low iron fences, a small gazebo, the large brick Western-style mansion with dark roof, forested hills behind). The remaining image(s) are the character reference. The character is Beatrice, the Golden Witch: long golden-blonde hair styled in a braided updo with a large deep-red rose hair ornament and a dark red ribbon, straight blunt bangs, a few loose curled side locks, bright blue eyes; dark brown-black gothic Victorian ball gown with thin orange-gold vertical stripes and a full long skirt, white lace frilled collar and wide frilled cuffs, dark red velvet choker, pink bow with a red jewel brooch on the chest. Use the character reference image(s) ONLY for her face, hair and outfit design; do NOT copy the pose, framing, camera angle or hand gesture of the reference images. Her pose must follow the description below exactly.
  Create a WIDE ESTABLISHING SHOT of that rose garden in warm late-afternoon light: wide stone-paved path in the foreground-left, lush beds of deep red roses, trimmed hedges with low iron fences, the brick Western mansion and forested hills in the distance, soft golden clouds. Camera: eye level, far away, the whole scene visible. Beatrice is SMALL in the frame (her full body only about 40% of the image height), seen in full figure from the side (profile, facing left), SITTING relaxed on a white wrought-iron garden bench under a rose-covered arch on the right side of the frame (around 70-80% of the frame width), legs crossed under her long skirt, one elbow on the bench armrest, holding a long thin golden kiseru pipe near her lips, a thin wisp of pale smoke rising, eyes half-closed with a calm smile. Several small glowing golden butterflies drift over the roses around her. Style: high-detail Japanese anime / visual-novel illustration in the spirit of Umineko When They Cry, gothic Victorian Western mansion atmosphere, golden witch mood, clean line art, rich painterly background detail, cinematic lighting. Desktop wallpaper, landscape 16:10. The left side and the middle of the frame are calm, lower-contrast scenery without important details, because app panels will be overlaid there; keep the character fully inside the frame with generous margin from all edges. Keep overall exposure bright enough with clear mid-tones, no large crushed-black areas. Absolutely no text, letters, words, numbers, signature, watermark or logo anywhere in the image.

[肖像大厅 草稿]
  Images 1 and 2 are scene references from the visual novel Umineko When They Cry: the entrance hall of the Ushiromiya family mansion (red patterned carpet, polished cream tile floor, dark wooden coffered ceiling, crystal chandelier, wooden grand staircase with red runner, crimson curtains). The remaining image(s) are the character reference. The character is Beatrice, the Golden Witch: long golden-blonde hair styled in a braided updo with a large deep-red rose hair ornament and a dark red ribbon, straight blunt bangs, a few loose curled side locks, bright blue eyes; dark brown-black gothic Victorian ball gown with thin orange-gold vertical stripes and a full long skirt, white lace frilled collar and wide frilled cuffs, dark red velvet choker, pink bow with a red jewel brooch on the chest. Use the character reference image(s) ONLY for her face, hair and outfit design; do NOT copy the pose, framing, camera angle or hand gesture of the reference images. Her pose must follow the description below exactly.
  Create a MEDIUM-WIDE SHOT of this grand entrance hall at night during a storm, seen from the floor of the hall looking toward a wide wooden grand staircase on the right half of the frame. The staircase has a carved balustrade and red runner and rises to a landing; on the wall above the landing hangs a huge portrait painting in an ornate gilded frame depicting Beatrice seated in her dark gown, with a small plain marble plaque below it whose surface is completely blank. A lit crystal chandelier hangs in the upper middle, tall windows with crimson curtains show rain streaks and a faint blue flash of distant lightning, warm candle wall sconces make the hall warm and luminous. Beatrice is shown in FULL FIGURE, medium-small in the frame (about 45% of the image height), STANDING on the staircase halfway up, seen from behind and slightly to the side: her back is turned to the viewer, one gloved hand resting on the banister, her head turned upward toward her own portrait, her long skirt trailing over the steps. She is placed around 65-80% of the frame width. Two or three faint golden butterflies float near the portrait. Style: high-detail Japanese anime / visual-novel illustration in the spirit of Umineko When They Cry, gothic Victorian Western mansion atmosphere, golden witch mood, clean line art, rich painterly background detail, cinematic lighting. Desktop wallpaper, landscape 16:10. The left side and the middle of the frame are calm, lower-contrast scenery without important details, because app panels will be overlaid there; keep the character fully inside the frame with generous margin from all edges. Keep overall exposure bright enough with clear mid-tones, no large crushed-black areas. Absolutely no text, letters, words, numbers, signature, watermark or logo anywhere in the image.

[黄金乡 草稿]
  Images 1 and 2 are the actual Golden Land backgrounds from the visual novel Umineko When They Cry (Episode 4, Alliance of the Golden Witch): the witch's Golden Land is a fantastical version of the Ushiromiya rose garden where the roses, the nectar and the butterflies are all gold. Recreate THIS place faithfully, keeping its signature look from images 1 and 2: a square plaza of pale stone tiles; an ornate open white arbor (round stepped marble plinth, slender columns, an openwork wrought-iron lattice dome) with two stone urns overflowing with glowing golden roses beside its steps; long trimmed hedges studded with countless glowing golden roses around the plaza; dark green forest silhouettes behind; and above it the uncanny meta-world sky of the witch: a vast swirling vortex of magenta, crimson and violet streaks, lit from within by golden light (keep this swirling magenta-violet sky, do not replace it with a normal sky). Golden light motes rise from the roses and many golden butterflies flutter everywhere. Brighten it compared to the references: the golden roses glow warmly and light the plaza, so the image is luminous with clear mid-tones. The remaining image(s) are the character reference. The character is Beatrice, the Golden Witch: long golden-blonde hair styled in a braided updo with a large deep-red rose hair ornament and a dark red ribbon, straight blunt bangs, a few loose curled side locks, bright blue eyes; dark brown-black gothic Victorian ball gown with thin orange-gold vertical stripes and a full long skirt, white lace frilled collar and wide frilled cuffs, dark red velvet choker, pink bow with a red jewel brooch on the chest. Use the character reference image(s) ONLY for her face, hair and outfit design; do NOT copy the pose, framing, camera angle or hand gesture of the reference images. Her pose must follow the description below exactly.
  Composition: the arbor stands right of center (around 55-70% of the frame width), the left part of the frame is the calm stone plaza, hedges and sky. Beatrice STANDS in full figure on the top step in front of the arbor, around 62-78% of the frame width, about 50% of the image height, facing the viewer, both arms spread wide and open in a grand welcoming gesture as if proclaiming "this is my Golden Land", chin raised, with a proud, radiant smile; a swirl of golden butterflies rises around her and her long skirt. Style: high-detail Japanese anime / visual-novel illustration in the spirit of Umineko When They Cry, gothic Victorian Western mansion atmosphere, golden witch mood, clean line art, rich painterly background detail, cinematic lighting. Desktop wallpaper, landscape 16:10. The left side and the middle of the frame are calm, lower-contrast scenery without important details, because app panels will be overlaid there; keep the character fully inside the frame with generous margin from all edges. Keep overall exposure bright enough with clear mid-tones, no large crushed-black areas. Absolutely no text, letters, words, numbers, signature, watermark or logo anywhere in the image.

[蔷薇庭园 定稿（外扩+重绘）]
  Image 1 is the approved wallpaper draft, but its outer border (the top band and the left and right bands) is only a blurred placeholder. Outpaint that border so the scene is seen from slightly further back: naturally extend the sky, ceiling, walls, architecture, plants and floor into the blurred border. Keep the sharp central area the same: same scene, same composition, same Beatrice with the same pose, same face, same colors and lighting. Then render the whole picture as a final high-resolution master with sharper, cleaner and richer details. Image 2 is the character reference for Beatrice's face and hair only (golden-blonde braided updo, deep-red rose ornament, dark red ribbon, blunt bangs, curled side locks, blue eyes); do not change her pose. Keep the left side and the middle calm and low-contrast. High-detail Japanese anime illustration, clean line art, 16:10 landscape. Absolutely no text, letters, words, numbers, signature, watermark or logo anywhere, including ironwork, frames and plaques. The ironwork of the rose arch and the bench is simple floral scrollwork, nothing that looks like letters. Warm late-afternoon light.

[肖像大厅 定稿（外扩+重绘）]
  Image 1 is the approved wallpaper draft, but its outer border (the top band and the left and right bands) is only a blurred placeholder. Outpaint that border so the scene is seen from slightly further back: naturally extend the sky, ceiling, walls, architecture, plants and floor into the blurred border. Keep the sharp central area the same: same scene, same composition, same Beatrice with the same pose, same face, same colors and lighting. Then render the whole picture as a final high-resolution master with sharper, cleaner and richer details. Image 2 is the character reference for Beatrice's face and hair only (golden-blonde braided updo, deep-red rose ornament, dark red ribbon, blunt bangs, curled side locks, blue eyes); do not change her pose. Keep the left side and the middle calm and low-contrast. High-detail Japanese anime illustration, clean line art, 16:10 landscape. Absolutely no text, letters, words, numbers, signature, watermark or logo anywhere, including ironwork, frames and plaques. The gilded portrait frame and the chandelier must have clear margin from the top edge. The marble plaque under the portrait stays completely blank. Rain on the windows. Lift the shadows a little: warm candlelight makes the hall feel luminous, not dark.

[黄金乡 定稿（外扩+重绘）]
  Image 1 is the approved wallpaper draft of the Golden Land from Umineko When They Cry, but its outer border (the wide band on the left, the top band and a thin band on the right) is only a blurred placeholder. Outpaint that border so the scene is seen from slightly further back: extend the pale stone-tile plaza, the hedges full of glowing golden roses, the dark forest silhouettes and the swirling magenta-crimson-violet vortex sky into the blurred border; the left side should become a wide, calm stretch of plaza, hedges and sky. Keep the sharp area the same: same arbor, same urns of golden roses, same Beatrice with arms spread wide in the same pose, same face, same colors and lighting. Then render the whole picture as a final high-resolution master with sharper, cleaner and richer details. Image 2 is the character reference for Beatrice's face and hair only (golden-blonde braided updo, deep-red rose ornament, dark red ribbon, blunt bangs, curled side locks, blue eyes); do not change her pose. Golden butterflies and gold light motes, luminous warm golden glow from the roses. High-detail Japanese anime illustration, clean line art, 16:10 landscape. Absolutely no text, letters, words, numbers, signature, watermark or logo anywhere.

[庭园栏杆去字补丁]
  This is a crop of an anime illustration showing a brick Western mansion at sunset. The long balcony railing across the middle of the mansion facade has a pattern that looks like letters. Redraw that railing as simple plain vertical stone balusters with a smooth top rail, with no letters, no symbols, no text. Keep everything else in the image exactly identical: same composition, colors, lighting, windows, trees, bricks and roof.

[视频金蝶素材（文生图）]
  A single glowing golden butterfly seen exactly from directly above, wings fully spread open and perfectly symmetrical, centered, filling about 70% of the frame, delicate ornate wing veins, luminous gold and amber with soft golden glow, anime magical style like the golden butterflies of the witch Beatrice in Umineko. Pure solid black background, nothing else, no text.
