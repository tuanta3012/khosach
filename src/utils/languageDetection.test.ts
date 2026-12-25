import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  detectLanguageFromText,
  getLanguageDisplayLabel,
  normalizeMetadataLanguageCode,
  resolveEffectiveLanguageCode,
} from './languageDetection';

test('detectLanguageFromText detects Vietnamese with high diacritic presence', () => {
  const vnText = 'Sách là ngọn đèn sáng dẫn lối tri thức cho mọi thế hệ người Việt Nam.';
  const detected = detectLanguageFromText(vnText);
  assert.equal(detected, 'vi');
});

test('detectLanguageFromText detects English when ascii Latin with common English stop words', () => {
  const enText = 'This is an example text written in English about the history of art and literature.';
  const detected = detectLanguageFromText(enText);
  assert.equal(detected, 'en');
});

test('detectLanguageFromText detects Chinese ideographs', () => {
  const zhText = '生活就像一盒巧克力，你永远不知道下一块会是什么味道。';
  const detected = detectLanguageFromText(zhText);
  assert.equal(detected, 'zh');
});

test('detectLanguageFromText detects Japanese hiragana/katakana', () => {
  const jaText = '吾輩は猫である。名前はまだ無い。どこで生れたかとんと見当がつかぬ。';
  const detected = detectLanguageFromText(jaText);
  assert.equal(detected, 'ja');
});

test('resolveEffectiveLanguageCode respects user override mode', () => {
  // auto mode keeps detected language
  assert.equal(resolveEffectiveLanguageCode('en', 'auto'), 'en');
  assert.equal(resolveEffectiveLanguageCode('vi', 'auto'), 'vi');

  // force Vietnamese overrides foreign detected language
  assert.equal(resolveEffectiveLanguageCode('en', 'vi'), 'vi');
  assert.equal(resolveEffectiveLanguageCode('zh', 'vi'), 'vi');

  // force foreign overrides Vietnamese detected language to English default
  assert.equal(resolveEffectiveLanguageCode('vi', 'foreign'), 'en');
  assert.equal(resolveEffectiveLanguageCode('ja', 'foreign'), 'ja');
});

test('getLanguageDisplayLabel returns readable labels', () => {
  assert.equal(getLanguageDisplayLabel('vi'), 'Tiếng Việt');
  assert.equal(getLanguageDisplayLabel('en'), 'Tiếng Anh');
  assert.equal(getLanguageDisplayLabel('zh'), 'Tiếng Trung');
  assert.equal(getLanguageDisplayLabel('ja'), 'Tiếng Nhật');
});

test('detectLanguageFromText detects French accurately even with circumflex vowels (â, ê, ô) and écho', () => {
  const frenchExcerpt =
    "Et si nous repensions l'école à partir des lois naturelles de l'apprentissage ? " +
    "Mon expérience d'écolière et d'adolescente dans les quartiers défavorisés d'Argenteuil " +
    "m'a profondément indignée : j'étais tout de même loin de m'imaginer le chiffre donné par " +
    "le rapport 2007. Plus de 100 000 élèves n'ont pas la maîtrise des compétences de base ; " +
    "leurs lacunes empêcheront ces élèves de poursuivre une scolarité normale au collège. " +
    "Un véritable écho de notre système éducatif et de son rôle.";
  assert.equal(detectLanguageFromText(frenchExcerpt), 'fr');

  // Even if a short Vietnamese publisher credit appears in the sample, French body text still wins
  const frenchWithViPublisher = `NXB Thế Giới\n${frenchExcerpt}`;
  assert.equal(detectLanguageFromText(frenchWithViPublisher), 'fr');
});

test('detectLanguageFromText detects German and Spanish accurately (including hay)', () => {
  const deText =
    'Die Geschichte beginnt an einem kalten Morgen. Über den Straßen liegt dichter Nebel, ' +
    'und ein junger Mann geht mit seinem Buch nicht nur für sich selbst, sondern für alle.';
  assert.equal(detectLanguageFromText(deText), 'de');

  const esText =
    'El niño aprendió a leer en una escuela pública de España con la ayuda de sus padres ' +
    'y todos los maestros. No hay nada más importante para todos cuando hay esperanza.';
  assert.equal(detectLanguageFromText(esText), 'es');
});

test('detectLanguageFromText still detects Vietnamese when book quotes a French title', () => {
  const viWithFrenchQuote =
    'Cuốn sách "Les lois naturelles de l’enfant" khám phá những quy luật tự nhiên trong sự phát triển ' +
    'của trẻ nhỏ dựa trên các nghiên cứu khoa học thần kinh hiện đại và giáo dục gia đình.';
  assert.equal(detectLanguageFromText(viWithFrenchQuote), 'vi');
});

test('detectLanguageFromText detects non-Latin scripts (Russian, Thai, Arabic, Korean) and never defaults them to vi', () => {
  const ruText = 'Все счастливые семьи похожи друг на друга, каждая несчастливая семья несчастлива по-своему.';
  assert.equal(detectLanguageFromText(ruText), 'other');

  const thText = 'การอ่านหนังสือเป็นจุดเริ่มต้นของการเรียนรู้และเปิดโลกทัศน์ใหม่ให้กับผู้อ่านทุกคน';
  assert.equal(detectLanguageFromText(thText), 'other');

  const arText = 'الكتاب خير جليس في الزمان والمكان، ومن يقرأ يفتح لنفسه أبواب المعرفة والحكمة.';
  assert.equal(detectLanguageFromText(arText), 'other');

  const koText = '책을 읽는 것은 새로운 세계로 떠나는 가장 조용하고 깊은 여행입니다.';
  assert.equal(detectLanguageFromText(koText), 'ko');
});

test('detectLanguageFromText detects other Latin languages (Portuguese, Italian, Romanian, Turkish, Polish) without confusing with vi', () => {
  const ptText =
    'Não são poucas as histórias que também mostram como você pode aprender tudo pelo caminho da leitura.';
  assert.equal(detectLanguageFromText(ptText), 'other');

  const itText =
    'Non è vero che tutto sia perduto, perché anche nella notte più buia sono molte le stelle della speranza.';
  assert.equal(detectLanguageFromText(itText), 'other');

  const roText =
    'Când am văzut această carte în librărie, am știut că este o poveste pentru toate generațiile și că merită citită.';
  assert.equal(detectLanguageFromText(roText), 'other');

  const trText =
    'Bu kitap için çok güzel düşünceler var ve bir gün herkes için daha iyi bir gelecek kurulacak değil mi.';
  assert.equal(detectLanguageFromText(trText), 'other');

  const plText =
    'Nie jest łatwo zrozumieć wszystko od razu, ale dla cierpliwego czytelnika każda książka staje się bliska.';
  assert.equal(detectLanguageFromText(plText), 'other');
});

test('detectLanguageFromText avoids defaulting short foreign titles/snippets (>= 12 letters) to vi', () => {
  assert.notEqual(detectLanguageFromText('Atomic Habits'), 'vi');
  assert.notEqual(detectLanguageFromText('Le Petit Prince'), 'vi');
});

test('normalizeMetadataLanguageCode maps extended ISO codes to other', () => {
  assert.equal(normalizeMetadataLanguageCode('pt-BR'), 'other');
  assert.equal(normalizeMetadataLanguageCode('it'), 'other');
  assert.equal(normalizeMetadataLanguageCode('ru'), 'other');
  assert.equal(normalizeMetadataLanguageCode('th'), 'other');
  assert.equal(normalizeMetadataLanguageCode('ro'), 'other');
  assert.equal(normalizeMetadataLanguageCode('ar'), 'other');
  assert.equal(normalizeMetadataLanguageCode('fr-FR'), 'fr');
});


