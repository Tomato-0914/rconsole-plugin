import fs from 'node:fs';
import _ from 'lodash';
import YAML from 'yaml';
import chokidar from 'chokidar';
import Base from "./base.js";

class RConfig extends Base{
    constructor(e) {
        super(e);
        this.configPath = `./plugins/${RConfig.pluginName}/config/`;
        // 默认配置（随仓库更新）和用户配置（首次启动从默认配置复制，不进 git）
        this.defaultPath = `${this.configPath}default_config/`;
        this.userPath = `${this.configPath}config/`;
        this.previousContent = new Map(); // 存储每个文件之前的内容
        this.initCfg();
    }

    /** 首次启动复制默认配置；已有配置则把默认配置里新增的项合并进去（保留注释） */
    initCfg() {
        if (!fs.existsSync(this.defaultPath)) {
            logger.error(`[R插件][配置文件] 默认配置目录不存在：${this.defaultPath}`);
            return;
        }
        fs.mkdirSync(this.userPath, { recursive: true });
        for (const file of fs.readdirSync(this.defaultPath)) {
            if (!/\.ya?ml$/i.test(file)) continue;
            const defFile = `${this.defaultPath}${file}`;
            const userFile = `${this.userPath}${file}`;
            try {
                if (!fs.existsSync(userFile)) {
                    // 旧版本的配置直接放在 config/ 下，有就搬过来，避免丢配置
                    const legacyFile = `${this.configPath}${file}`;
                    if (fs.existsSync(legacyFile)) {
                        fs.copyFileSync(legacyFile, userFile);
                        logger.mark(`[R插件][配置文件] 已迁移旧配置 ${legacyFile} → ${userFile}`);
                    } else {
                        fs.copyFileSync(defFile, userFile);
                        logger.mark(`[R插件][配置文件] 已生成 ${userFile}`);
                        continue;
                    }
                }
                this.mergeCfg(userFile, defFile, file);
            } catch (err) {
                logger.error(`[R插件][配置文件] 初始化 ${file} 失败：${err.message}`);
            }
        }
    }

    /** 默认配置里有、用户配置里没有的项，按默认配置中的位置插入（连同注释） */
    mergeCfg(userFile, defFile, name) {
        const userDoc = YAML.parseDocument(fs.readFileSync(userFile, 'utf8'));
        const defDoc = YAML.parseDocument(fs.readFileSync(defFile, 'utf8'));
        if (!YAML.isMap(userDoc.contents) || !YAML.isMap(defDoc.contents)) return;

        const added = [];
        const merge = (userMap, defMap, prefix) => {
            const items = userMap.items;
            let insertAt = -1; // 上一个已存在的默认项在用户配置中的位置
            for (const defItem of defMap.items) {
                const key = defItem?.key?.value;
                if (key === undefined) continue;
                const index = items.findIndex(item => item?.key?.value === key);
                if (index === -1) {
                    items.splice(insertAt + 1, 0, defItem);
                    insertAt++;
                    added.push(`${prefix}${key}`);
                } else {
                    insertAt = index;
                    if (YAML.isMap(items[index].value) && YAML.isMap(defItem.value)) {
                        merge(items[index].value, defItem.value, `${prefix}${key}.`);
                    }
                }
            }
        };
        merge(userDoc.contents, defDoc.contents, '');

        if (added.length) {
            fs.writeFileSync(userFile, userDoc.toString(), 'utf8');
            logger.mark(`[R插件][配置文件] ${name} 新增配置项：${added.join(', ')}`);
        }
    }

    getConfig(name) {
        return this.getYaml(name);
    }

    getField(name, field) {
        const config = this.getConfig(name);
        return config[field];
    }

    updateField(name, field, value) {
        let config = this.getConfig(name);
        config[field] = value;
        logger.mark(`[R插件][修改配置项][${name}][${field}]修改为：${value}`);
        this.saveAllConfig(name, config);
    }

    deleteField(name, field) {
        let config = this.getConfig(name);
        delete config[field];
        this.saveAllConfig(name, config);
    }

    getYaml(name, isWatch = true) {
        let file = this.getFilePath(name);
        const yaml = YAML.parse(fs.readFileSync(file, 'utf8'));

        if (isWatch) {
            this.previousContent.set(name, yaml); // 保存初始内容
            this.watch(file, name);
        }
        return yaml;
    }

    /** 有默认配置的读用户配置（config/config/），help、version 这类随插件更新的仍在 config/ 下 */
    getFilePath(name) {
        if (fs.existsSync(`${this.defaultPath}${name}.yaml`)) {
            return `${this.userPath}${name}.yaml`;
        }
        return `${this.configPath}${name}.yaml`;
    }

    watch(file, name) {
        const watcher = chokidar.watch(file);

        watcher.on('change', path => {
            const currentContent = YAML.parse(fs.readFileSync(path, 'utf8'));
            const previousContent = this.previousContent.get(name);

            if (!_.isEqual(previousContent, currentContent)) {
                logger.mark(`[R插件][配置文件]：${name}已经被重置`);
                this.previousContent.set(name, currentContent); // 更新之前的内容
            }
        });
    }

    saveAllConfig(name, data) {
        let file = this.getFilePath(name);
        if (_.isEmpty(data)) {
            fs.existsSync(file) && fs.unlinkSync(file);
        } else {
            fs.writeFileSync(file, this.toYamlKeepComments(file, data), 'utf8');
        }
        this.watch(file, name);
    }

    /** 在原文件上只改动变了的值，注释、引号和空行都保留 */
    toYamlKeepComments(file, data) {
        if (!fs.existsSync(file)) return YAML.stringify(data);
        const doc = YAML.parseDocument(fs.readFileSync(file, 'utf8'));
        if (!YAML.isMap(doc.contents)) return YAML.stringify(data);

        const old = doc.toJSON() || {};
        for (const key of Object.keys(old)) {
            if (!(key in data)) doc.delete(key);
        }
        for (const [key, value] of Object.entries(data)) {
            if (_.isEqual(old[key], value)) continue;
            const node = doc.get(key, true);
            if (YAML.isScalar(node) && (value === null || typeof value !== 'object')) {
                node.value = value; // 直接改值，行尾注释和引号风格不变
                continue;
            }
            const newNode = doc.createNode(value);
            if (node) {
                newNode.comment = node.comment;
                newNode.commentBefore = node.commentBefore;
                if (YAML.isCollection(node) && YAML.isCollection(newNode)) newNode.flow = node.flow;
            }
            doc.set(key, newNode);
        }
        return doc.toString();
    }
}

export default new RConfig();
