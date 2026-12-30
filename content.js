// 从存储中获取设置，默认值
let settings = {};
let settingsLoaded = false;
const translatedTextStyleName = 'translated-text';

// 新版 X 的推文结构选择器
// 顶层推文项：<div role="article" data-href="/user/status/id">
// 正文文本：推文项内的 <span id="_r_xxx_-text">
const TWEET_ITEM_SELECTOR = 'div[role="article"][data-href]';
const TEXT_SPAN_SELECTOR = 'span[id$="-text"]';

function initializeSettings() {
    return new Promise((resolve) => {
        chrome.storage.sync.get({
            isEnabled: true,
            targetLanguage: 'zh',
            sourceLanguages: ['en', 'ja', 'ko', 'es', 'de'],
            showLanguageTag: true
        }, function (result) {
            settings = result;
            resolve(settings);
        });
    });
}

// 初始化设置
const settingsReady = initializeSettings();

// 翻译器缓存（按源语言 + 目标语言复用 Translator 实例）
const translators = new Map();
const translatorPromises = new Map();

async function getTranslator(sourceLanguage, targetLanguage) {
    const key = `${sourceLanguage}->${targetLanguage}`;
    if (translators.has(key)) {
        return translators.get(key);
    }
    if (translatorPromises.has(key)) {
        return translatorPromises.get(key);
    }

    const promise = Translator.create({
        sourceLanguage: sourceLanguage,
        targetLanguage: targetLanguage
    }).then((translator) => {
        translators.set(key, translator);
        translatorPromises.delete(key);
        return translator;
    }).catch((error) => {
        translatorPromises.delete(key);
        throw error;
    });

    translatorPromises.set(key, promise);
    return promise;
}

// 使用Chrome内置翻译API翻译纯文本（保留 \n 等字符由调用方校验）
async function translateRaw(text, sourceLanguage, targetLanguage) {
    if (!text) return text;

    if (!('Translator' in self)) {
        console.warn('Chrome Translator API not supported, falling back to original text');
        return text;
    }

    try {
        const translator = await getTranslator(sourceLanguage, targetLanguage);
        const translatedText = await translator.translate(text);
        return translatedText || text;
    } catch (error) {
        console.error("Chrome Translator API error:", error);
        return text;
    }
}

// 已处理正文内容记录：container -> 上次翻译时的原文
let translatedSources = new WeakMap();
// 正在翻译的请求：container -> { text }
let inFlightRequests = new WeakMap();

function getExistingTranslation(container) {
    for (const child of container.children) {
        if (child.classList && child.classList.contains(translatedTextStyleName)) {
            return child;
        }
    }
    return null;
}

function removeTranslationsIn(container) {
    for (const child of Array.from(container.children)) {
        if (child.classList && child.classList.contains(translatedTextStyleName)) {
            child.remove();
        }
    }
}

function clearAllTranslations() {
    document.querySelectorAll(`.${translatedTextStyleName}`).forEach(el => el.remove());
    translatedSources = new WeakMap();
    inFlightRequests = new WeakMap();
}

// 辅助函数：获取语言名称
function getLanguageName(langCode) {
    const languageNames = {
        'zh': '中',
        'ja': '日',
        'ko': '韩',
        'en': '英',
        'es': '西',
        'fr': '法',
        'de': '德',
        'ru': '俄'
    };
    return languageNames[langCode] || langCode;
}

// 辅助函数：获取源语言中文简称
function getSourceLanguageName(langCode) {
    const sourceNames = {
        'en': '英',
        'ja': '日',
        'ko': '韩',
        'es': '西',
        'de': '德',
        'fr': '法',
        'ru': '俄'
    };
    return sourceNames[langCode] || langCode;
}

function stripIds(root) {
    if (root.removeAttribute) root.removeAttribute('id');
    if (root.querySelectorAll) {
        root.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
    }
}

// 将 span 内的文本、换行和超链接解析为结构化内容
// 超链接用 ⟦索引⟧ 占位符保留，等翻译完成后再还原为原 <a> 节点
function serializeContent(span) {
    const anchors = [];
    const items = [];

    const pushText = (value) => {
        if (!value) return;
        const segments = value.split('\n');
        segments.forEach((segment, index) => {
            if (index > 0) {
                items.push({type: 'newline'});
            }
            if (segment !== '') {
                const last = items[items.length - 1];
                if (last && last.type === 'text') {
                    last.text += segment;
                } else {
                    items.push({type: 'text', text: segment});
                }
            }
        });
    };

    const walk = (node) => {
        if (node.nodeType === Node.TEXT_NODE) {
            pushText(node.nodeValue || '');
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;

        if (node.tagName === 'BR') {
            items.push({type: 'newline'});
            return;
        }

        if (node.tagName === 'A') {
            const clone = node.cloneNode(true);
            stripIds(clone);
            const index = anchors.length;
            anchors.push(clone);
            items.push({type: 'anchor', index: index});
            return;
        }

        node.childNodes.forEach(walk);
    };

    span.childNodes.forEach(walk);

    const text = items.map(item => {
        if (item.type === 'text') return item.text;
        if (item.type === 'newline') return '\n';
        return `⟦${item.index}⟧`;
    }).join('');

    return {items, anchors, text};
}

// 解析翻译后的文本，把占位符还原成链接；校验换行和占位符是否完整
function parseCombinedTranslation(translated, content) {
    if (!translated) return null;

    const originalNewlines = (content.text.match(/\n/g) || []).length;
    const translatedNewlines = (translated.match(/\n/g) || []).length;
    if (originalNewlines !== translatedNewlines) return null;

    const anchorCount = content.anchors.length;
    if (anchorCount === 0) {
        return [{type: 'text', text: translated}];
    }

    const parts = [];
    const seen = new Set();
    const markerRegex = /⟦\s*(\d+)\s*⟧|\[\[\s*(\d+)\s*\]\]/g;
    let lastIndex = 0;
    let match;

    while ((match = markerRegex.exec(translated)) !== null) {
        const index = Number(match[1] !== undefined ? match[1] : match[2]);
        if (index >= anchorCount || seen.has(index)) return null;
        seen.add(index);

        if (match.index > lastIndex) {
            parts.push({type: 'text', text: translated.slice(lastIndex, match.index)});
        }
        parts.push({type: 'anchor', node: content.anchors[index]});
        lastIndex = markerRegex.lastIndex;
    }

    if (seen.size !== anchorCount) return null;

    if (lastIndex < translated.length) {
        parts.push({type: 'text', text: translated.slice(lastIndex)});
    }

    return parts;
}

// 整段提交失败时（模型破坏占位符或丢失换行），退化为逐段翻译
async function translateContentFallback(content, sourceLanguage, targetLanguage) {
    const parts = [];

    for (const item of content.items) {
        if (item.type === 'newline') {
            parts.push({type: 'newline'});
            continue;
        }
        if (item.type === 'anchor') {
            parts.push({type: 'anchor', node: content.anchors[item.index]});
            continue;
        }

        const text = item.text;
        if (!text.trim()) {
            parts.push({type: 'text', text: text});
            continue;
        }

        const leading = (text.match(/^\s*/) || [''])[0];
        const trailing = (text.match(/\s*$/) || [''])[0];
        const core = text.slice(leading.length, text.length - trailing.length);
        if (!core) {
            parts.push({type: 'text', text: text});
            continue;
        }

        const translated = await translateRaw(core, sourceLanguage, targetLanguage);
        parts.push({type: 'text', text: leading + (translated || core) + trailing});
    }

    return parts;
}

// 翻译整段正文内容（同时包含换行和链接占位符）
async function translateStructuredContent(span, sourceLanguage, targetLanguage) {
    const content = serializeContent(span);
    if (!content.text.trim()) return null;

    const combined = await translateRaw(content.text, sourceLanguage, targetLanguage);
    const parsed = parseCombinedTranslation(combined, content);
    if (parsed) {
        return {content, parts: parsed};
    }

    // 模型把占位符改坏或吞掉换行时，使用逐段翻译兜底
    const parts = await translateContentFallback(content, sourceLanguage, targetLanguage);
    return {content, parts};
}

function partsToPlainText(parts) {
    if (!parts) return '';
    return parts.map(part => {
        if (part.type === 'text') return part.text;
        if (part.type === 'newline') return '\n';
        if (part.type === 'anchor' && part.node) {
            return part.node.innerText || part.node.textContent || '';
        }
        return '';
    }).join('');
}

function createTranslationElement(sourceLanguage, parts) {
    const translationDiv = document.createElement('div');
    translationDiv.className = translatedTextStyleName;

    if (settings.showLanguageTag) {
        const langLabel = `${getSourceLanguageName(sourceLanguage)}译${getLanguageName(settings.targetLanguage)}:`;
        const strong = document.createElement('strong');
        strong.textContent = langLabel;
        translationDiv.appendChild(strong);
        translationDiv.appendChild(document.createTextNode(' '));
    }

    parts.forEach(part => {
        if (part.type === 'text') {
            translationDiv.appendChild(document.createTextNode(part.text));
        } else if (part.type === 'newline') {
            translationDiv.appendChild(document.createTextNode('\n'));
        } else if (part.type === 'anchor' && part.node) {
            translationDiv.appendChild(part.node.cloneNode(true));
        }
    });

    return translationDiv;
}

// 处理单个正文 span
async function processTextSpan(span) {
    if (!settingsLoaded || !settings.isEnabled) return;
    if (!span || !span.isConnected) return;

    const container = span.parentElement;
    if (!container) return;

    // 新版 X 中部分推文（如 X 自带机翻后）没有 lang 属性，直接跳过避免误翻
    const rawLang = container.getAttribute('lang');
    if (!rawLang) return;

    const sourceLanguage = rawLang.toLowerCase().split('-')[0];
    const targetLanguage = (settings.targetLanguage || 'zh').toLowerCase().split('-')[0];

    if (sourceLanguage === targetLanguage) return;
    if (!settings.sourceLanguages.includes(sourceLanguage)) return;

    const originalText = (span.innerText || span.textContent || '').trim();
    if (!originalText) return;

    const existingTranslation = getExistingTranslation(container);
    if (translatedSources.get(container) === originalText && existingTranslation) {
        return;
    }

    const pending = inFlightRequests.get(container);
    if (pending && pending.text === originalText) {
        return;
    }

    const request = {text: originalText};
    inFlightRequests.set(container, request);

    let result;
    try {
        result = await translateStructuredContent(span, sourceLanguage, targetLanguage);
    } catch (error) {
        console.error('翻译失败:', error);
        if (inFlightRequests.get(container) === request) {
            inFlightRequests.delete(container);
        }
        return;
    }

    // 请求已被新请求替换或被重置时丢弃旧结果
    if (inFlightRequests.get(container) !== request) return;
    inFlightRequests.delete(container);

    if (!span.isConnected || !container.isConnected) return;
    if (!settings.isEnabled) return;
    if ((settings.targetLanguage || 'zh').toLowerCase().split('-')[0] !== targetLanguage) return;

    const currentText = (span.innerText || span.textContent || '').trim();
    if (currentText !== originalText) {
        // 翻译期间文本发生变化（例如展开“显示更多”），重新处理
        processTextSpan(span);
        return;
    }

    removeTranslationsIn(container);

    const translatedPlain = result && result.parts ? partsToPlainText(result.parts).trim() : '';
    if (!translatedPlain || translatedPlain === originalText) {
        translatedSources.set(container, originalText);
        return;
    }

    const translationDiv = createTranslationElement(sourceLanguage, result.parts);
    container.appendChild(translationDiv);
    translatedSources.set(container, originalText);
}

// 翻译推文项中的所有正文
function translateTweet(tweetElement) {
    if (!tweetElement || !tweetElement.querySelectorAll) return;

    if (tweetElement.matches && tweetElement.matches(TEXT_SPAN_SELECTOR)) {
        processTextSpan(tweetElement);
        return;
    }

    tweetElement.querySelectorAll(TEXT_SPAN_SELECTOR).forEach(span => {
        processTextSpan(span);
    });
}

function translateAllTweets() {
    if (!settingsLoaded || !settings.isEnabled) return;
    document.querySelectorAll(TWEET_ITEM_SELECTOR).forEach(tweetEl => {
        translateTweet(tweetEl);
    });
}

// 预加载语言模型
async function preloadLanguageModels() {
    const targetLanguage = settings.targetLanguage || 'zh';
    const languages = Array.from(new Set(settings.sourceLanguages || ['en', 'ja', 'ko', 'es', 'de']));

    for (const lang of languages) {
        try {
            await getTranslator(lang, targetLanguage);
            console.log(`模型 ${lang} -> ${targetLanguage} 已就绪`);
        } catch (error) {
            console.error(`加载模型失败 ${lang}:`, error);
        }
    }
}

// 监听新增推文 / 正文变化
const pendingTweets = new Set();
const pendingSpans = new Set();
let flushTimer = null;

function enqueueNode(node) {
    if (!node) return;

    if (node.nodeType === Node.TEXT_NODE) {
        const parent = node.parentElement;
        if (parent && parent.closest) {
            const span = parent.closest(TEXT_SPAN_SELECTOR);
            if (span) pendingSpans.add(span);
        }
        return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;

    // 跳过我们自己插入的译文节点，避免观察器循环触发
    if (node.closest && node.closest(`.${translatedTextStyleName}`)) return;

    if (node.closest) {
        const closestSpan = node.closest(TEXT_SPAN_SELECTOR);
        if (closestSpan) pendingSpans.add(closestSpan);
    }

    if (node.matches && node.matches(TEXT_SPAN_SELECTOR)) {
        pendingSpans.add(node);
    }

    if (node.matches && node.matches(TWEET_ITEM_SELECTOR)) {
        pendingTweets.add(node);
    }

    if (node.querySelectorAll) {
        node.querySelectorAll(TWEET_ITEM_SELECTOR).forEach(tweet => pendingTweets.add(tweet));
        node.querySelectorAll(TEXT_SPAN_SELECTOR).forEach(span => pendingSpans.add(span));
    }
}

function flushPending() {
    flushTimer = null;

    const tweets = Array.from(pendingTweets);
    const spans = Array.from(pendingSpans);
    pendingTweets.clear();
    pendingSpans.clear();

    if (!settingsLoaded || !settings.isEnabled) return;

    tweets.forEach(tweet => {
        if (tweet.isConnected) translateTweet(tweet);
    });

    spans.forEach(span => {
        if (span.isConnected) processTextSpan(span);
    });
}

function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(flushPending, 150);
}

const observer = new MutationObserver((mutations) => {
    mutations.forEach((mutation) => {
        if (mutation.type === 'characterData') {
            const parent = mutation.target.parentElement;
            if (parent && parent.closest) {
                const span = parent.closest(TEXT_SPAN_SELECTOR);
                if (span) pendingSpans.add(span);
            }
            return;
        }

        mutation.addedNodes.forEach(enqueueNode);
    });

    if (pendingTweets.size || pendingSpans.size) {
        scheduleFlush();
    }
});

// 监听“显示更多”按钮点击（新版按钮没有 data-testid，通过所在正文容器关联）
function findDirectTextSpan(container) {
    for (const child of container.children) {
        if (child.matches && child.matches(TEXT_SPAN_SELECTOR)) {
            return child;
        }
    }
    return null;
}

function scheduleRetranslate(span, delay) {
    setTimeout(() => {
        if (!span || !span.isConnected) return;
        if (!settingsLoaded || !settings.isEnabled) return;
        processTextSpan(span);
    }, delay);
}

document.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    const button = target.closest('button');
    if (!button || !button.parentElement) return;

    const span = findDirectTextSpan(button.parentElement);
    if (!span) return;

    // React 更新文本可能有延迟，多触发几次确保展开后的全文被重新翻译
    scheduleRetranslate(span, 150);
    scheduleRetranslate(span, 600);
    scheduleRetranslate(span, 1200);
}, true);

// 监听来自popup的消息
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "toggleTranslation") {
        settingsReady.then(() => {
            settings.isEnabled = request.enabled;
            chrome.storage.sync.set({isEnabled: settings.isEnabled}, function () {
                console.log("Translation enabled status is now " + settings.isEnabled);
            });

            if (settings.isEnabled) {
                translateAllTweets();
            } else {
                clearAllTranslations();
                pendingTweets.clear();
                pendingSpans.clear();
            }

            sendResponse({success: true, isEnabled: settings.isEnabled});
        });
        return true;
    } else if (request.action === "getStatus") {
        settingsReady.then(() => {
            sendResponse({isEnabled: settings.isEnabled});
        });
        return true;
    } else if (request.action === "updateOptions") {
        settingsReady.then(() => {
            settings = Object.assign({
                isEnabled: true,
                targetLanguage: 'zh',
                sourceLanguages: ['en', 'ja', 'ko', 'es', 'de'],
                showLanguageTag: true
            }, request.options || {});
            console.log("Options updated", settings);

            clearAllTranslations();
            pendingTweets.clear();
            pendingSpans.clear();

            if (settings.isEnabled) {
                translateAllTweets();
            }

            sendResponse({success: true, settings: settings});
        });
        return true;
    } else if (request.action === "preloadLanguageModels") {
        settingsReady.then(() => preloadLanguageModels());
        sendResponse({success: true});
        return true;
    }

    return true;
});

// 设置加载完成后：处理页面上已有推文并开始观察变化
settingsReady.then(() => {
    settingsLoaded = true;

    if (document.body) {
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            characterData: true
        });
    }

    if (settings.isEnabled) {
        translateAllTweets();
    }
});
