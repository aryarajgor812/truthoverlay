const { ipcRenderer } = require('electron');
const { marked } = require('marked');

// Configure marked
marked.setOptions({
    breaks: true,
    gfm: true,
    headerIds: false,
    mangle: false
});

// Default Configuration
const DEFAULT_API_KEY = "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";
const DEFAULT_MODEL = "z-ai/glm-4.5-air:free";
const MAX_RETRIES = 3;
const TIMEOUT_MS = 60000;

// Tab Management
let tabs = [];
let activeTabId = null;
let nextTabId = 1;
let isScreenCaptureEnabled = false;

// DOM Elements
const tabBar = document.getElementById('tab-bar');
const contentArea = document.getElementById('content-area');
const glassContainer = document.querySelector('.glass-container');

// Settings Elements
const settingsModal = document.getElementById('settings-modal');
const openRouterKeyInput = document.getElementById('openrouter-key');
const modelIdInput = document.getElementById('model-id');
const webSearchToggle = document.getElementById('web-search-toggle');
const searchSettingsDiv = document.getElementById('search-settings');
const googleKeyInput = document.getElementById('google-key');
const googleCxInput = document.getElementById('google-cx');
const saveSettingsBtn = document.getElementById('save-settings');
const cancelSettingsBtn = document.getElementById('cancel-settings');

// Load Settings
let settings = {
    openRouterKey: localStorage.getItem('to_or_key') || '',
    modelId: localStorage.getItem('to_model') || DEFAULT_MODEL,
    webSearchEnabled: localStorage.getItem('to_web_search') === 'true',
    googleKey: localStorage.getItem('to_google_key') || 'AIzaSyA_JEobcPJaadDoVZn99EO-3WLPlzYHWr4',
    googleCx: localStorage.getItem('to_google_cx') || 'd2af962019e7843b8',
    opacity: localStorage.getItem('to_opacity') || '1'
};

// Apply initial opacity
ipcRenderer.send('set-opacity', settings.opacity);

//  ═══════════════════════════════════════════════════════════
//  TAB SYSTEM
//  ═══════════════════════════════════════════════════════════

function createTab() {
    const tabId = nextTabId++;
    const tab = {
        id: tabId,
        title: `Tab ${tabId}`,
        conversationHistory: [],
        userInput: '',
        response: '',
        sources: []
    };

    tabs.push(tab);
    renderTab(tab);
    switchToTab(tabId);
    return tabId;
}

function renderTab(tab) {
    const tabEl = document.createElement('div');
    tabEl.className = 'tab';
    tabEl.dataset.tabId = tab.id;
    tabEl.innerHTML = `
        <span class="tab-title">${tab.title}</span>
        <i class="fa-solid fa-xmark tab-close"></i>
    `;

    tabEl.addEventListener('click', (e) => {
        if (!e.target.classList.contains('tab-close')) {
            switchToTab(tab.id);
        }
    });

    tabEl.querySelector('.tab-close').addEventListener('click', (e) => {
        e.stopPropagation();
        closeTab(tab.id);
    });

    tabBar.appendChild(tabEl);
}

function switchToTab(tabId) {
    activeTabId = tabId;

    document.querySelectorAll('.tab').forEach(t => {
        if (parseInt(t.dataset.tabId) === tabId) {
            t.classList.add('active');
        } else {
            t.classList.remove('active');
        }
    });

    renderTabContent(tabId);
}

function renderTabContent(tabId) {
    const tab = tabs.find(t => t.id === tabId);
    if (!tab) return;

    contentArea.innerHTML = `
        <div class="tab-content active" data-content-id="${tabId}">
            <textarea class="user-input" placeholder="Enter a claim to verify..."></textarea>
            <div class="response-area ${tab.response ? '' : 'hidden'}"></div>
        </div>
    `;

    const input = contentArea.querySelector('.user-input');
    const responseArea = contentArea.querySelector('.response-area');

    if (tab.response) {
        displayResponse(tab.response, tab.sources, responseArea);
    }

    input.addEventListener('input', () => {
        input.style.height = 'auto';
        input.style.height = input.scrollHeight + 'px';
        adjustWindowHeight();
    });

    input.addEventListener('keydown', async (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            if (input.value.trim() === '') return;
            await handleSubmission(input.value.trim(), tabId);
        }
    });

    input.focus();
    adjustWindowHeight();
}

function closeTab(tabId) {
    if (tabs.length === 1) return;

    tabs = tabs.filter(t => t.id !== tabId);
    document.querySelector(`[data-tab-id="${tabId}"]`).remove();

    if (activeTabId === tabId) {
        switchToTab(tabs[tabs.length - 1].id);
    }
}

//  ═══════════════════════════════════════════════════════════
//  WEB SEARCH
//  ═══════════════════════════════════════════════════════════

async function performWebSearch(query) {
    if (!settings.googleKey || !settings.googleCx) {
        throw new Error('Google Search API Key or Engine ID missing in settings.');
    }

    const url = `https://www.googleapis.com/customsearch/v1?key=${settings.googleKey}&cx=${settings.googleCx}&q=${encodeURIComponent(query)}&num=10`;

    const response = await fetch(url);
    if (!response.ok) {
        const err = await response.json();
        throw new Error(err.error?.message || 'Search failed');
    }

    const data = await response.json();
    if (!data.items || data.items.length === 0) {
        return {
            searchContext: "No search results found.",
            sources: []
        };
    }

    const sources = data.items.map((item, index) => ({
        index: index + 1,
        title: item.title,
        snippet: item.snippet,
        url: item.link,
        domain: new URL(item.link).hostname
    }));

    const searchContext = sources.map(s =>
        `[${s.index}] ${s.title}\n${s.snippet}\nSource: ${s.domain}`
    ).join('\n\n');

    return { searchContext, sources };
}

//  ═══════════════════════════════════════════════════════════
//  FACT-CHECKING SYSTEM
//  ═══════════════════════════════════════════════════════════

async function handleSubmission(query, tabId) {
    const tab = tabs.find(t => t.id === tabId);
    if (!tab) return;

    const input = contentArea.querySelector('.user-input');
    const responseArea = contentArea.querySelector('.response-area');

    input.disabled = true;
    responseArea.classList.remove('hidden');
    responseArea.innerHTML = '<div class="loading-message">🌐 Checking connection...</div>';
    adjustWindowHeight();

    let sources = [];

    try {
        const hasNetwork = await checkNetwork();
        if (!hasNetwork) {
            throw new Error('No internet connection');
        }

        let imageContent = null;
        if (isScreenCaptureEnabled) {
            responseArea.innerHTML = '<div class="loading-message">📸 Capturing screen...</div>';
            adjustWindowHeight();
            try {
                const base64 = await ipcRenderer.invoke('get-screen-capture');
                imageContent = {
                    type: 'image_url',
                    image_url: {
                        url: base64
                    }
                };
                // Show preview
                responseArea.innerHTML = `<div class="loading-message">📸 Screen captured. Analyzing...</div>
                    <div style="text-align: center; margin: 10px 0;">
                        <img src="${base64}" style="max-width: 100%; max-height: 200px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.1);" />
                    </div>`;
                adjustWindowHeight();
            } catch (err) {
                console.error('Screen capture failed:', err);
                // Continue without image but warn?
                responseArea.innerHTML += `<div class="error-message" style="font-size: 0.8em;">⚠️ Screen capture failed: ${err.message}</div>`;
            }
        }

        let searchContext = "";
        if (settings.webSearchEnabled) {
            responseArea.innerHTML = '<div class="loading-message">🔍 Gathering evidence from the web...</div>';
            adjustWindowHeight();
            try {
                const searchData = await performWebSearch(query);
                searchContext = searchData.searchContext;
                sources = searchData.sources;
            } catch (searchErr) {
                console.warn('Web search failed:', searchErr);
                searchContext = `[Web Search Failed: ${searchErr.message}]`;
            }
        }

        const systemPrompt = `You are TruthOverlay - an elite fact-checking and truth verification AI.

YOUR MISSION: Verify claims with scientific precision and respond ONLY in this format:

**VERDICT: [TRUE/FALSE/UNCERTAIN]**

**EXPLANATION:**
[2-3 sentences explaining why, citing evidence from web search results by number like [1], [2]]

CRITICAL RULES:
1. **ALWAYS** start with "VERDICT: TRUE" or "VERDICT: FALSE" or "VERDICT: UNCERTAIN"
2. Use web search results as PRIMARY evidence - cite them as [1], [2], etc.
3. If the input is a question, convert it to a statement first
4. Be concise - 2-3 sentences maximum for explanation
5. NO conversational fluff - only verdict and facts
6. If uncertain due to lack of evidence, say "VERDICT: UNCERTAIN"

WEB SEARCH RESULTS:
${searchContext || 'No web search performed'}

Example Output:
VERDICT: FALSE

EXPLANATION: The claim contradicts scientific consensus. According to NASA [1] and peer-reviewed studies [2], the Earth is an oblate spheroid, confirmed by satellite imagery and physics.`;

        const userMessageContent = [];
        userMessageContent.push({ type: 'text', text: query });

        if (imageContent) {
            userMessageContent.push(imageContent);
            userMessageContent.push({ type: 'text', text: "\n\n[System Note: The user provided a screen capture. Use visual evidence from the image to verify the claim.]" });
        }

        tab.conversationHistory = [
            { role: "system", content: systemPrompt },
            { role: "user", content: userMessageContent }
        ];

        responseArea.innerHTML += '<div class="loading-message">⚖️ Verifying claim...</div>';
        adjustWindowHeight();

        // Force Vision model if image is present
        const modelOverride = imageContent ? 'x-ai/grok-4.1-fast' : null;
        const result = await makeAPICallWithRetry(tab.conversationHistory, MAX_RETRIES, modelOverride);
        const assistantMessage = result.choices[0].message;
        const finalAnswer = assistantMessage.content;

        tab.conversationHistory.push({
            role: 'assistant',
            content: finalAnswer
        });

        tab.response = finalAnswer;
        tab.sources = sources;

        displayResponse(finalAnswer, sources, responseArea);

    } catch (error) {
        console.error('Error:', error);
        let errorDisplay = error.message;

        if (error.message.includes('Rate limit') || error.message.includes('429')) {
            errorDisplay = `<strong>Rate Limit Exceeded</strong><br>The shared API key is busy. Please go to <strong>Settings (⚙️)</strong> and enter your own <strong>OpenRouter API Key</strong> to fix this.`;
        }

        responseArea.innerHTML = `<div class="error-message">
            <strong>❌ Error:</strong><br>
            ${errorDisplay}
        </div>`;
    } finally {
        input.disabled = false;
        input.value = '';
        input.style.height = 'auto';
        input.focus();
        adjustWindowHeight();
    }
}

function displayResponse(finalAnswer, sources, responseArea) {
    const verdictMatch = finalAnswer.match(/VERDICT:\s*(TRUE|FALSE|UNCERTAIN)/i);
    const verdict = verdictMatch ? verdictMatch[1].toUpperCase() : 'UNCERTAIN';

    let badgeClass = 'verdict-uncertain';
    let badgeIcon = '❓';
    if (verdict === 'TRUE') {
        badgeClass = 'verdict-true';
        badgeIcon = '✓';
    } else if (verdict === 'FALSE') {
        badgeClass = 'verdict-false';
        badgeIcon = '✗';
    }

    const renderedMarkdown = marked.parse(finalAnswer);

    let sourcesHTML = '';
    if (sources.length > 0) {
        sourcesHTML = `
            <div class="sources-section">
                <h4>📚 Sources</h4>
                <ol class="sources-list">
                    ${sources.map(s => `
                        <li>
                            <a href="${s.url}" target="_blank" class="source-link">
                                <span class="source-title">${s.title}</span>
                                <span class="source-domain">${s.domain}</span>
                            </a>
                        </li>
                    `).join('')}
                </ol>
            </div>
        `;
    }

    responseArea.innerHTML = `
        <div class="verdict-badge ${badgeClass}">
            <span class="verdict-icon">${badgeIcon}</span>
            <span class="verdict-text">${verdict}</span>
        </div>
        <div class="response-content">${renderedMarkdown}</div>
        ${sourcesHTML}
    `;

    adjustWindowHeight();
}

async function makeAPICallWithRetry(messages, retries = MAX_RETRIES, modelOverride = null) {
    const apiKey = settings.openRouterKey || DEFAULT_API_KEY;
    const model = modelOverride || settings.modelId;

    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);

            const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${apiKey}`,
                    "Content-Type": "application/json",
                    "HTTP-Referer": "https://truthoverlay.app",
                    "X-Title": "TruthOverlay"
                },
                body: JSON.stringify({
                    "model": model,
                    "messages": messages,
                    "temperature": 0.7,
                    "max_tokens": 3000
                }),
                signal: controller.signal
            });

            clearTimeout(timeoutId);

            if (!response.ok) {
                const errorData = await response.json().catch(() => ({}));
                const errorMsg = errorData.error?.message || response.statusText;

                if (response.status === 401) {
                    throw new Error('Invalid API key');
                } else if (response.status === 429) {
                    if (attempt < retries) {
                        await sleep(attempt * 2000);
                        continue;
                    }
                    throw new Error('Rate limit exceeded');
                } else if (response.status >= 500) {
                    if (attempt < retries) {
                        await sleep(attempt * 1000);
                        continue;
                    }
                    throw new Error(`Server error: ${errorMsg}`);
                }

                throw new Error(`API Error (${response.status}): ${errorMsg}`);
            }

            const result = await response.json();

            if (!result.choices || !result.choices[0] || !result.choices[0].message) {
                throw new Error('Invalid response format');
            }

            return result;

        } catch (error) {
            if (error.name === 'AbortError') {
                if (attempt < retries) continue;
                throw new Error('Request timed out');
            }

            if (attempt >= retries || error.message.includes('Invalid API key')) {
                throw error;
            }

            await sleep(attempt * 1000);
        }
    }

    throw new Error('Max retries exceeded');
}

//  ═══════════════════════════════════════════════════════════
//  UTILITIES
//  ═══════════════════════════════════════════════════════════

async function checkNetwork() {
    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);

        const response = await fetch('https://openrouter.ai/api/v1/models', {
            method: 'HEAD',
            signal: controller.signal
        });

        clearTimeout(timeoutId);
        return response.ok || response.status === 401;
    } catch (error) {
        return false;
    }
}

function adjustWindowHeight() {
    // Calculate total height including bottom bar and padding
    const contentHeight = glassContainer.scrollHeight;
    // Ensure minimum height of 250px and max of 800px
    const newHeight = Math.min(Math.max(contentHeight + 40, 250), 800);
    ipcRenderer.send('resize-window', { width: 900, height: newHeight });
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

//  ═══════════════════════════════════════════════════════════
//  EVENT LISTENERS
//  ═══════════════════════════════════════════════════════════

ipcRenderer.on('set-input-text', (event, text) => {
    if (activeTabId) {
        const tab = tabs.find(t => t.id === activeTabId);
        if (tab) {
            const input = contentArea.querySelector('.user-input');
            input.value = text;
            input.focus();
            adjustWindowHeight();
        }
    }
});

document.querySelector('.fa-plus').addEventListener('click', () => {
    createTab();
});

document.querySelector('.fa-minus').addEventListener('click', () => {
    ipcRenderer.send('close-app');
});

document.querySelector('.fa-gear').addEventListener('click', () => {
    openRouterKeyInput.value = settings.openRouterKey;
    modelIdInput.value = settings.modelId;
    webSearchToggle.checked = settings.webSearchEnabled;
    googleKeyInput.value = settings.googleKey;
    googleCxInput.value = settings.googleCx;

    // Opacity
    const opacitySlider = document.getElementById('opacity-slider');
    const opacityValue = document.getElementById('opacity-value');
    opacitySlider.value = settings.opacity;
    opacityValue.textContent = Math.round(settings.opacity * 100) + '%';

    if (settings.webSearchEnabled) {
        searchSettingsDiv.classList.remove('hidden');
    } else {
        searchSettingsDiv.classList.add('hidden');
    }

    settingsModal.classList.remove('hidden');
});

// Opacity Slider Listener
document.getElementById('opacity-slider').addEventListener('input', (e) => {
    const val = e.target.value;
    document.getElementById('opacity-value').textContent = Math.round(val * 100) + '%';
    ipcRenderer.send('set-opacity', val);
});

webSearchToggle.addEventListener('change', (e) => {
    if (e.target.checked) {
        searchSettingsDiv.classList.remove('hidden');
    } else {
        searchSettingsDiv.classList.add('hidden');
    }
});

cancelSettingsBtn.addEventListener('click', () => {
    // Revert opacity if cancelled
    ipcRenderer.send('set-opacity', settings.opacity);
    settingsModal.classList.add('hidden');
});

saveSettingsBtn.addEventListener('click', () => {
    settings.openRouterKey = openRouterKeyInput.value.trim();
    settings.modelId = modelIdInput.value.trim() || DEFAULT_MODEL;
    settings.webSearchEnabled = webSearchToggle.checked;
    settings.googleKey = googleKeyInput.value.trim();
    settings.googleCx = googleCxInput.value.trim();
    settings.opacity = document.getElementById('opacity-slider').value;

    localStorage.setItem('to_or_key', settings.openRouterKey);
    localStorage.setItem('to_model', settings.modelId);
    localStorage.setItem('to_web_search', settings.webSearchEnabled);
    localStorage.setItem('to_google_key', settings.googleKey);
    localStorage.setItem('to_google_cx', settings.googleCx);
    localStorage.setItem('to_opacity', settings.opacity);

    settingsModal.classList.add('hidden');
});

settingsModal.addEventListener('click', (e) => {
    if (e.target === settingsModal) {
        settingsModal.classList.add('hidden');
    }
});

document.getElementById('close-settings-btn').addEventListener('click', () => {
    settingsModal.classList.add('hidden');
});

//  ═══════════════════════════════════════════════════════════
//  QUICK ACTIONS & THEME
//  ═══════════════════════════════════════════════════════════

document.getElementById('btn-clipboard').addEventListener('click', async () => {
    try {
        const text = await navigator.clipboard.readText();
        if (text) {
            if (activeTabId) {
                const tab = tabs.find(t => t.id === activeTabId);
                const input = contentArea.querySelector('.user-input');
                input.value = text;
                handleSubmission(text, activeTabId);
            }
        }
    } catch (err) {
        console.error('Failed to read clipboard:', err);
    }
});

// Image Analysis
document.getElementById('btn-image').addEventListener('click', () => {
    console.log('🖼️ Image button clicked');
    document.getElementById('image-input').click();
});

const btnScreenCapture = document.getElementById('btn-screen-capture');
btnScreenCapture.addEventListener('click', () => {
    isScreenCaptureEnabled = !isScreenCaptureEnabled;
    if (isScreenCaptureEnabled) {
        btnScreenCapture.classList.add('active');
        btnScreenCapture.style.color = '#00f2ff';
        btnScreenCapture.style.borderColor = '#00f2ff';
        btnScreenCapture.style.boxShadow = '0 0 10px rgba(0, 242, 255, 0.3)';
    } else {
        btnScreenCapture.classList.remove('active');
        btnScreenCapture.style.color = '';
        btnScreenCapture.style.borderColor = '';
        btnScreenCapture.style.boxShadow = '';
    }
});

document.getElementById('image-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    console.log('📁 File selected:', file ? file.name : 'none');

    if (!file) return;

    // Validate file
    if (!file.type.match(/image\/(jpeg|png|webp)/)) {
        alert('Please select a valid image (JPG, PNG, or WEBP)');
        return;
    }

    if (file.size > 5 * 1024 * 1024) {
        alert('Image too large. Max size: 5MB');
        return;
    }

    if (!activeTabId) {
        alert('Please create a tab first');
        return;
    }

    const tab = tabs.find(t => t.id === activeTabId);
    const responseArea = contentArea.querySelector('.response-area');
    const input = contentArea.querySelector('.user-input');

    input.disabled = true;
    responseArea.classList.remove('hidden');

    // Display image preview
    responseArea.innerHTML = `<div class="loading-message">📷 Processing image...</div>
        <div style="text-align: center; margin: 10px 0;">
            <img src="${URL.createObjectURL(file)}" style="max-width: 100%; max-height: 300px; border-radius: 8px; box-shadow: 0 2px 8px rgba(0,0,0,0.1);" />
        </div>`;
    adjustWindowHeight();

    try {
        // Convert to base64
        console.log('🔄 Converting to base64...');
        const base64 = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
        console.log('✅ Base64 conversion complete, size:', base64.length);

        const apiKey = settings.openRouterKey || DEFAULT_API_KEY;

        // STEP 1: Vision Extraction (Using Grok 4.1 Fast)
        console.log('👁️ Starting vision analysis...');
        responseArea.innerHTML = `<div class="loading-message">👁️ Analyzing image with Grok...</div>
            <div style="text-align: center; margin: 10px 0;">
                <img src="${URL.createObjectURL(file)}" style="max-width: 100%; max-height: 300px; border-radius: 8px; box-shadow: 0 2px 8px rgba(0,0,0,0.1);" />
            </div>`;
        adjustWindowHeight();

        const visionModel = 'x-ai/grok-4.1-fast';
        console.log('Using vision model:', visionModel);

        const visionResponse = await fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                'HTTP-Referer': 'https://truthoverlay.app',
                'X-Title': 'TruthOverlay'
            },
            body: JSON.stringify({
                model: visionModel,
                messages: [
                    {
                        role: 'user',
                        content: [
                            {
                                type: 'text',
                                text: 'Describe this image in extreme detail.'
                            },
                            {
                                type: 'image_url',
                                image_url: {
                                    url: base64
                                }
                            }
                        ]
                    }
                ]
            })
        });

        console.log('Vision API status:', visionResponse.status);

        if (!visionResponse.ok) {
            const errorData = await visionResponse.json().catch(() => ({}));
            console.error('Vision API error:', errorData);
            throw new Error('Vision API failed: ' + (errorData.error?.message || visionResponse.statusText));
        }

        const visionResult = await visionResponse.json();

        if (!visionResult.choices || !visionResult.choices[0] || !visionResult.choices[0].message) {
            throw new Error('Invalid vision API response');
        }

        const imageDescription = visionResult.choices[0].message.content;
        console.log('✅ Vision Description:', imageDescription.substring(0, 100) + '...');

        // STEP 2: Truth Verification
        console.log('⚖️ Starting verification...');
        responseArea.innerHTML = '<div class="loading-message">⚖️ Verifying facts...</div>';
        adjustWindowHeight();

        const verificationPrompt = `You are TruthOverlay. Analyze this image description for misinformation.

IMAGE DESCRIPTION:
${imageDescription}

Respond ONLY in this format:

**VERDICT: [TRUE/FALSE/UNCERTAIN]**

**EXPLANATION:**
[2-3 sentences]`;

        const verificationMessages = [
            { role: 'system', content: verificationPrompt },
            { role: 'user', content: 'Verify this.' }
        ];

        const verificationResult = await makeAPICallWithRetry(verificationMessages);
        const finalAnalysis = verificationResult.choices[0].message.content;

        // Update tab
        tab.conversationHistory = verificationMessages;
        tab.conversationHistory.push({
            role: 'assistant',
            content: finalAnalysis
        });
        tab.response = finalAnalysis;

        // Display result
        displayResponse(finalAnalysis, [], responseArea);

    } catch (error) {
        console.error('Image analysis error:', error);
        responseArea.innerHTML = `<div class="error-message">
            <strong>❌ Error:</strong><br>
            ${error.message}
        </div>`;
    } finally {
        input.disabled = false;
        adjustWindowHeight();
        e.target.value = ''; // Reset file input
    }
});

// Theme Toggle
const themeBtn = document.getElementById('btn-theme');
themeBtn.addEventListener('click', () => {
    document.body.classList.toggle('dark-mode');
    const isDark = document.body.classList.contains('dark-mode');
    themeBtn.className = isDark ? 'fa-solid fa-sun' : 'fa-solid fa-moon';
    localStorage.setItem('to_theme', isDark ? 'dark' : 'light');
});

// Load Theme
if (localStorage.getItem('to_theme') === 'dark') {
    document.body.classList.add('dark-mode');
    themeBtn.className = 'fa-solid fa-sun';
}

// Voice Mode (Speech-to-Text)
let recognition = null;
let isListening = false;

if ('webkitSpeechRecognition' in window) {
    console.log('✓ Web Speech API available');
    recognition = new webkitSpeechRecognition();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = 'en-US';

    recognition.onstart = () => {
        console.log('🎤 Started');
        document.getElementById('voice-visualizer').classList.remove('hidden');
        document.getElementById('btn-voice').style.color = '#ff3b30';
        document.getElementById('btn-voice').classList.add('fa-beat-fade');
        adjustWindowHeight();
    };

    recognition.onend = () => {
        console.log('🛑 Ended');
        resetVoiceUI();
        isListening = false;
    };

    recognition.onresult = (event) => {
        let finalTranscript = '';
        for (let i = event.resultIndex; i < event.results.length; ++i) {
            if (event.results[i].isFinal) {
                finalTranscript += event.results[i][0].transcript;
                console.log('✅', finalTranscript);
            }
        }

        if (finalTranscript && activeTabId) {
            const input = contentArea.querySelector('.user-input');
            if (input) {
                const currentVal = input.value;
                input.value = currentVal + (currentVal.length > 0 && !currentVal.endsWith(' ') ? ' ' : '') + finalTranscript;
                input.scrollTop = input.scrollHeight;
                adjustWindowHeight();
            }
        }
    };

    recognition.onerror = (event) => {
        console.error('❌', event.error);
        if (event.error === 'not-allowed') {
            isListening = false;
            alert('Microphone blocked. Check Windows Privacy Settings.');
            resetVoiceUI();
        } else if (event.error !== 'no-speech' && event.error !== 'network') {
            console.warn(event.error);
        }
    };
} else {
    console.error('❌ STT not supported');
    document.getElementById('btn-voice').style.display = 'none';
}

function resetVoiceUI() {
    document.getElementById('voice-visualizer').classList.add('hidden');
    document.getElementById('btn-voice').style.color = '';
    document.getElementById('btn-voice').classList.remove('fa-beat-fade');
    adjustWindowHeight();
}

document.getElementById('btn-voice').addEventListener('click', () => {
    if (!recognition) return;

    console.log('🖱️ Click', isListening ? 'STOP' : 'START');

    if (isListening) {
        isListening = false;
        recognition.stop();
    } else {
        try {
            recognition.start();
            isListening = true;
        } catch (e) {
            console.error(e);
            alert('Failed: ' + e.message);
        }
    }
});

//  ═══════════════════════════════════════════════════════════
//  INITIALIZATION
//  ═══════════════════════════════════════════════════════════

createTab();

