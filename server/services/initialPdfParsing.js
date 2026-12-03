
import fs from "fs/promises";
import { PDFParse } from "pdf-parse";

export const parsePDF = async (filePath) => {
    let parser;

    try {
        const buffer = await fs.readFile(filePath);

        parser = new PDFParse({ data: buffer });

        const result = await parser.getText();

        return {
            text: result.text,
            pages: result.total,
            totalCharacters: result.text.length
        };

    } catch (error) {
        console.error("PDF Parsing Error:", error);
        throw new Error(`Failed to parse PDF: ${error.message}`);

    } finally {
        if (parser) {
            await parser.destroy();
        }
    }
};
